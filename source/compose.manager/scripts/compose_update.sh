#!/bin/bash
# Sourced by compose.sh after resolving arguments, credentials and the stack lock.
# shellcheck disable=SC2154

update_compose() {
  local -a pull_command=("${compose_base[@]}" "${update_profile_args[@]}" -p "$name" "$@")
  if [ "$debug" = true ]; then
    log_msg DEBUG "${compose_base[*]} ${update_profile_args[*]} -p $name $*" >&2
  fi
  if [ "$automatic_update" = true ]; then
    pull_command=(timeout "${COMPOSE_COMMAND_TIMEOUT:-1800}" "${pull_command[@]}")
  fi
  if [ -n "${update_pull_output:-}" ] && [ "${1:-}" = pull ]; then
    if [ -t 1 ] && [ -t 2 ]; then
      # Preserve Compose's interactive progress while recording retry evidence.
      local quoted
      printf -v quoted '%q ' "${pull_command[@]}"
      SHELL=/bin/bash script -qefc "$quoted" "$update_pull_output"
    else
      "${pull_command[@]}" 2>&1 | tee "$update_pull_output"
      local -a codes=("${PIPESTATUS[@]}")
      if [ "${codes[1]}" -ne 0 ]; then
        log_msg ERROR "无法捕获注册表拉取输出"
        pull_retry_refused=true
        return 1
      fi
      return "${codes[0]}"
    fi
  else
    "${pull_command[@]}"
  fi
}

pull_stack_images() {
  local rc delay parsed
  pull_retry_refused=false
  if [ -z "${update_pull_output:-}" ]; then
    if ! update_pull_output=$(mktemp); then
      log_msg ERROR "无法创建注册表拉取诊断信息"
      pull_retry_refused=true
      return 1
    fi
  fi
  while true; do
    pull_attempts=$((pull_attempts + 1))
    update_compose pull "$@"
    rc=$?
    if [ "$rc" -eq 0 ]; then return 0; fi
    if [ "$pull_retry_refused" = true ]; then return "$rc"; fi
    delay=$("${COMPOSE_MANAGER_PHP:-php}" "$script_directory/registry_retry.php" "$update_pull_output")
    parsed=$?
    if [ "$parsed" -eq 1 ]; then return "$rc"; fi
    pull_retry_refused=true
    if [ "$parsed" -ne 0 ] || [[ ! "$delay" =~ ^([3-9]|[12][0-9]|3[01])$ ]]; then
      log_msg ERROR "无法确定注册表重试延迟，拒绝自动重试"
      echo "无法确定注册表重试延迟，拒绝自动重试。请查看上方的注册表错误。"
      return "$rc"
    fi
    if [ "$delay" -gt 30 ]; then
      log_msg WARNING "注册表限流要求等待超过 30 秒，已停止且不再重试。请稍后再试更新。"
      echo "注册表限流要求等待超过 30 秒，已停止且不再重试。请稍后再试更新。"
      return "$rc"
    fi
    if [ "$pull_attempts" -ge 3 ]; then
      log_msg WARNING "注册表限流在重试 2 次后仍未解除，已停止。请稍后再试更新。"
      echo "注册表限流在尝试 3 次后仍未解除，已停止。请稍后再试更新。"
      return "$rc"
    fi
    log_msg WARNING "注册表限流；等待 $delay 秒后进行第 $pull_attempts 次拉取重试（共 2 次）。"
    echo "注册表限流；等待 $delay 秒后进行第 $pull_attempts 次拉取重试（共 2 次）。"
    sleep "$delay" || return "$rc"
    pull_retry_refused=false
  done
}

update_outcome() {
  local outcome="$1"
  if [ -n "$update_outcome_file" ]; then
    if ! printf '%s\n' "$outcome" > "$update_outcome_file"; then
      log_msg ERROR "无法为 $name 写入更新结果"
      return 1
    fi
  fi
  log_msg INFO "$name 的更新结果：$outcome"
}

update_failed() {
  local code="$1" phase="$2"
  save_result failed "$code" update
  update_outcome failed
  log_msg ERROR "栈 $name ${phase}失败（退出码：$code）"
  echo "栈 $name ${phase}失败（退出码：$code）"
  return "$code"
}

update_target_images() {
  # shellcheck disable=SC2016  # These variables belong to PHP.
  "${COMPOSE_MANAGER_PHP:-php}" -r '
$config = json_decode(stream_get_contents(STDIN), true, 512, JSON_THROW_ON_ERROR);
if (!is_array($config["services"] ?? null) || empty($config["name"])) {
    throw new RuntimeException("缺少已解析的 Compose 服务或项目名。");
}
$separator = filter_var(getenv("COMPOSE_COMPATIBILITY"), FILTER_VALIDATE_BOOLEAN) ? "_" : "-";
foreach ($config["services"] as $service => $definition) {
    // Compose names build-only images from the resolved project and service.
    $image = $definition["image"] ?? ($config["name"] . $separator . $service);
    if (!is_string($image) || $image === "" || strpbrk($image, "|\r\n") !== false) {
        throw new RuntimeException("目标镜像无效，服务：" . $service);
    }
    echo $service, "|", $image, PHP_EOL;
}
'
}

prepare_stack_images() {
  local rc pull_attempts=0
  preparation_phase="拉取镜像"
  local -a scope=() pull_args=()
  if [ "$#" -gt 0 ]; then scope=(-- "$@"); fi
  if [ "$build_on_update" = true ]; then
    rebuild=true
    pull_args+=(--ignore-buildable)
  elif [ "$automatic_update" = true ]; then
    pull_args+=(--ignore-buildable)
  fi
  echo "正在拉取最新镜像..."
  pull_stack_images "${pull_args[@]}" "${scope[@]}"
  rc=$?
  if [ "$rc" -ne 0 ] && [ "$pull_retry_refused" != true ] && [ "$pull_attempts" -lt 3 ] &&
      [ "$build_on_update" != true ] && [ "$automatic_update" != true ]; then
    log_msg WARNING "$name 拉取失败；正在跳过可构建服务重新拉取并重建"
    pull_stack_images --ignore-buildable "${scope[@]}"
    rc=$?
    if [ "$rc" -eq 0 ]; then rebuild=true; fi
  fi
  if [ "$rc" -ne 0 ]; then return "$rc"; fi
  if [ "$rebuild" = true ]; then
    preparation_phase="构建镜像"
    echo "正在用最新基础镜像重建镜像..."
    update_compose build --pull "${scope[@]}"
    rc=$?
    if [ "$rc" -ne 0 ]; then
      log_msg WARNING "$name 使用 --pull 构建失败；正在用本地基础镜像重试"
      echo "使用 --pull 构建失败；正在用本地基础镜像重试..."
      update_compose build "${scope[@]}"
      rc=$?
    fi
  fi
  return "$rc"
}

run_stack_update() {
  local ids id details current_image image_ref image_id rc rebuild=false needs_update=false
  local service state oneoff configured_services profiles profile arg targets config_json had_skips=false preparation_phase
  local old_images="" new_images=""
  local -a up_args=(-d "${cmd_args[@]}") stale_images=() services=() candidates=()
  local -a update_profile_args=(--profile '*')
  local -A counts=() running=() stopped=() unsafe=() container_services=()
  local -A configured=() selected=() container_images=() target_images=() service_images=()
  local -a container_ids=()

  for arg in "${cmd_args[@]}"; do
    if [ "$arg" = --remove-orphans ]; then
      echo "范围更新不能移除无关的孤立容器；请使用单独的生命周期操作。"
      update_failed 1 "处理 --remove-orphans "
      return 1
    fi
  done

  # Enumerate the runtime project, not the saved/default profile selection.
  if ! ids=$(docker ps --no-trunc -aq --filter "label=com.docker.compose.project=$name"); then
    update_failed 1 "列举容器"
    return 1
  fi
  # Older Compose accepts wildcard config but not every wildcard up/dependency path.
  if ! profiles=$(update_compose config --profiles); then
    update_failed 1 "解析配置档"
    return 1
  fi
  update_profile_args=()
  while IFS= read -r profile; do
    [ -n "$profile" ] || continue
    if [[ ! "$profile" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]]; then
      update_failed 1 "读取配置档元数据"
      return 1
    fi
    update_profile_args+=(--profile "$profile")
  done <<< "$profiles"
  if ! configured_services=$(update_compose config --services); then
    update_failed 1 "解析服务"
    return 1
  fi
  while IFS= read -r service; do
    [ -z "$service" ] || configured[$service]=true
  done <<< "$configured_services"
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    container_ids+=("$id")
  done <<< "$ids"
  if (( ${#container_ids[@]} )); then
    if ! details=$(docker inspect --format='{{.Id}}|{{ index .Config.Labels "com.docker.compose.service" }}|{{.State.Status}}|{{ index .Config.Labels "com.docker.compose.oneoff" }}|{{.Image}}' "${container_ids[@]}"); then
      update_failed 1 "检查容器"
      return 1
    fi
  else
    details=""
  fi
  while IFS='|' read -r id service state oneoff current_image; do
    [ -n "$id" ] || continue
    case "${oneoff,,}" in true) continue ;; esac
    if [[ ! "$service" =~ ^[a-zA-Z0-9_.-]+$ ]] || [ -z "$state" ] || [ -z "$current_image" ]; then
      update_failed 1 "读取容器服务元数据"
      return 1
    fi
    if [ -z "${counts[$service]:-}" ]; then
      candidates+=("$service")
    fi
    counts[$service]=$(( ${counts[$service]:-0} + 1 ))
    container_services[$id]="$service"
    container_images[$id]="$current_image"
    case "$state" in
      running) running[$service]=true ;;
      exited|created) stopped[$service]=true ;;
      *) unsafe[$service]="$state" ;;
    esac
  done <<< "$details"

  for service in "${candidates[@]}"; do
    if [ -z "${configured[$service]:-}" ]; then
      echo "跳过服务 '$service'：Compose 中已不再定义。"
      log_msg WARNING "跳过更新 $name/$service：服务已不再定义"
      had_skips=true
    elif [ -n "${unsafe[$service]:-}" ]; then
      echo "跳过服务 '$service'：容器状态 ${unsafe[$service]} 需要处理。"
      log_msg WARNING "跳过更新 $name/$service：容器状态 ${unsafe[$service]}"
      had_skips=true
    elif [ -n "${stopped[$service]:-}" ] && { [ "$include_stopped" != true ] || [ "$automatic_update" = true ]; }; then
      echo "服务 '$service' 保持不变：未包含已停止的容器。"
      if [ -n "${running[$service]:-}" ]; then
        log_msg WARNING "跳过更新 $name/$service：运行中与已停止的副本混合"
        had_skips=true
      fi
    else
      services+=("$service")
      selected[$service]=true
      up_args+=(--scale "$service=${counts[$service]}")
    fi
  done
  if (( ${#services[@]} == 0 )); then
    echo "栈 '$name' 没有符合条件的服务；未更改任何镜像或容器。"
    save_result success 0 update
    if [ "$had_skips" = true ]; then update_outcome partial; else update_outcome skipped; fi
    return $?
  fi

  # Capture only selected containers, including tags moved by an earlier pull.
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    service="${container_services[$id]:-}"
    if [ -n "$service" ] && [ -n "${selected[$service]:-}" ]; then
      old_images+="${container_images[$id]}"$'\n'
    fi
  done <<< "$ids"

  prepare_stack_images "${services[@]}"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    update_failed "$rc" "$preparation_phase"
    return "$rc"
  fi

  if [ "$automatic_update" = true ]; then
    # Config service selection includes dependencies; read a keyed map, not an image list.
    if ! config_json=$(update_compose config --format json -- "${services[@]}") ||
       ! targets=$(update_target_images <<< "$config_json"); then
      update_failed 1 "解析目标镜像"
      return 1
    fi
    while IFS='|' read -r service image_ref; do
      [ -z "$service" ] || service_images[$service]="$image_ref"
    done <<< "$targets"
    for service in "${services[@]}"; do
      image_ref="${service_images[$service]:-}"
      if [ -z "$image_ref" ]; then
        update_failed 1 "解析目标镜像"
        return 1
      fi
      if [ -z "${target_images[$image_ref]:-}" ]; then
        if ! image_id=$(docker image inspect --format='{{.Id}}' "$image_ref") || [ -z "$image_id" ]; then
          update_failed 1 "检查镜像"
          return 1
        fi
        target_images[$image_ref]="$image_id"
      fi
      selected[$service]="${target_images[$image_ref]}"
    done
    while IFS= read -r id; do
      [ -n "$id" ] || continue
      service="${container_services[$id]:-}"
      if [ -n "$service" ] && [ -n "${selected[$service]:-}" ] &&
         [ "${container_images[$id]}" != "${selected[$service]}" ]; then
        needs_update=true
      fi
    done <<< "$ids"
  fi
  if [ "$automatic_update" = true ] && [ "$needs_update" != true ]; then
    echo "栈 '$name' 没有更新。"
    save_result success 0 update
    if [ "$had_skips" = true ]; then update_outcome partial; else update_outcome unchanged; fi
    return $?
  fi

  if plugin_setting_enabled CREATE_MISSING_EXTERNAL_NETWORKS; then
    if ! create_missing_external_networks "${compose_base[@]}" "${update_profile_args[@]}" -p "$name"; then
      update_failed 1 "创建网络"
      return 1
    fi
  fi
  # A completed build must not be repeated by a service's pull_policy.
  # Manual updates still allow Compose to build a missing local image when not opted in.
  up_args+=(--pull never --no-deps)
  if [ "$rebuild" = true ] || [ "$automatic_update" = true ]; then
    up_args+=(--no-build)
  fi
  echo "正在重建容器..."
  update_compose up "${up_args[@]}" -- "${services[@]}"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    update_failed "$rc" "重建容器"
    return "$rc"
  fi

  if ! new_images=$(update_compose images -q -- "${services[@]}"); then
    update_failed 1 "列举已更新的镜像"
    return 1
  fi
  mapfile -t stale_images < <(
    comm -23 \
      <(printf '%s\n' "$old_images" | sed 's/^sha256://' | grep -E '^[[:xdigit:]]{64}$' | sort -u) \
      <(printf '%s\n' "$new_images" | sed 's/^sha256://' | grep -E '^[[:xdigit:]]{64}$' | sort -u)
  )
  if (( ${#stale_images[@]} )); then
    # Never force removal: other stacks may still use these images.
    if ! docker rmi "${stale_images[@]}"; then
      log_msg WARNING "$name 的一些已被取代的镜像仍在使用中或无法移除"
    fi
  fi
  if [ -n "$stack_path" ] && [ -d "$stack_path" ]; then
    date -Iseconds > "$stack_path/started_at"
  fi
  save_result success 0 update
  if [ "$had_skips" = true ]; then
    update_outcome partial || return 1
    echo "符合条件的服务已更新；栈 '$name' 中的一些服务已被跳过。"
  else
    update_outcome updated || return 1
    echo "栈 '$name' 中选定的服务已更新成功。"
  fi
}
