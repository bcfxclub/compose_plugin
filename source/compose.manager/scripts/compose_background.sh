#!/bin/sh
# Compose Manager - Background command runner
# Runs a compose command fully in background, captures output to last_cmd.log,
# and sends an Unraid system notification on success or failure.
#
# Args: <compose_sh_args...>
#   Must include -s <stack_path> so the log and result are written correctly.
#   All other args are passed verbatim to compose.sh.

# shellcheck disable=SC1091
. "$(dirname "$0")/common.sh"

COMPOSE_SH="$(dirname "$0")/compose.sh"
NOTIFY="${COMPOSE_NOTIFY_SCRIPT:-/usr/local/emhttp/webGui/scripts/notify}"

# Parse stack path (-s) from the argument list so we know where to write the log
STACK_PATH=""
OPERATION=""
NEXT_S=""
NEXT_C=""
for i in "$@"; do
  if [ -n "$NEXT_S" ]; then STACK_PATH="$i"; NEXT_S=""; continue; fi
  if [ -n "$NEXT_C" ]; then OPERATION="$i"; NEXT_C=""; continue; fi
  case "$i" in
    -s)  NEXT_S=1 ;;
    -s*) STACK_PATH="${i#-s}" ;;
    -c)  NEXT_C=1 ;;
    -c*) OPERATION="${i#-c}" ;;
  esac
done

LOG_FILE="${STACK_PATH}/last_cmd.log"
LOCK_FILE="${STACK_PATH}/.compose.lock"
PROJECT_NAME=$(basename "$STACK_PATH")

# Ensure the stack directory exists before writing
if [ -z "$STACK_PATH" ] || [ ! -d "$STACK_PATH" ]; then
  composeLogger "后台命令失败：找不到栈路径（$STACK_PATH）" error compose daemon
  if [ -x "$NOTIFY" ]; then
    "$NOTIFY" -e 'Compose Manager' -s "Background command failed: $PROJECT_NAME" \
      -d "无法确定后台操作的栈路径。" -i 'warning'
  fi
  exit 1
fi

# Use flock to queue operations per-stack — if another background command is
# already running on this stack, we wait for it to finish before starting.
exec 9>"$LOCK_FILE"
if ! flock -w 600 9; then
  MSG="Timed out waiting for lock on '$PROJECT_NAME' after 10 minutes."
  composeLogger "$MSG" error compose daemon
  if [ -x "$NOTIFY" ]; then
    "$NOTIFY" -e 'Compose Manager' -s "Background $OPERATION timed out: $PROJECT_NAME" -d "$MSG" -i 'warning'
  fi
  exit 1
fi

# Create a readable header in the log
{
  echo "=== Compose Manager 后台运行 ==="
  echo "Stack:     $PROJECT_NAME"
  echo "Operation: $OPERATION"
  echo "Started:   $(date)"
  echo "======================================="
  echo ""
} > "$LOG_FILE"

# Run compose.sh, capturing all output (stdout + stderr) and appending to the log
composeLogger "正在为 $PROJECT_NAME 启动后台 $OPERATION" info compose daemon
OUTCOME_FILE=""
OUTCOME=""
if [ "$OPERATION" = update ]; then
  if ! OUTCOME_FILE=$(mktemp); then
    composeLogger "无法创建后台更新结果文件" error compose daemon
    exit 1
  fi
  trap 'rm -f "$OUTCOME_FILE"' EXIT
  set -- "$@" --update-outcome-file "$OUTCOME_FILE"
fi
bash "$COMPOSE_SH" "$@" >> "$LOG_FILE" 2>&1
RC=$?
if [ "$RC" -eq 0 ] && [ "$OPERATION" = update ]; then
  OUTCOME=$(cat "$OUTCOME_FILE")
  case "$OUTCOME" in
    updated|unchanged|skipped|partial) ;;
    *)
      echo "更新返回了无效的结果：$OUTCOME" >> "$LOG_FILE"
      RC=1
      ;;
  esac
fi

{
  echo ""
  echo "======================================="
  echo "Finished:  $(date)"
  echo "退出码：$RC"
  echo "======================================="
} >> "$LOG_FILE"

# Lock is released automatically when fd 9 closes (script exits)

# Send Unraid notification
if [ "$RC" -eq 0 ] && [ "$OUTCOME" = partial ]; then
  MSG="'$PROJECT_NAME' 中的部分服务出于安全原因被跳过，请查看更新日志。"
  composeLogger "$MSG" warning compose daemon
  if [ -x "$NOTIFY" ]; then
    "$NOTIFY" -e 'Compose Manager' -s "栈更新不完整：$PROJECT_NAME" -d "$MSG" -i warning
  fi
elif [ "$RC" -eq 0 ] && [ "$OUTCOME" = skipped ]; then
  MSG="'$PROJECT_NAME' 中没有符合条件的服务；镜像与容器均未更改。"
  composeLogger "$MSG" info compose daemon
  if [ -x "$NOTIFY" ]; then
    "$NOTIFY" -e 'Compose Manager' -s "栈更新已跳过：$PROJECT_NAME" -d "$MSG"
  fi
elif [ $RC -eq 0 ]; then
  MSG="Stack '$PROJECT_NAME' ($OPERATION) completed successfully."
  composeLogger "$MSG" info compose daemon
  if [ -x "$NOTIFY" ]; then
    "$NOTIFY" -e 'Compose Manager' -s "Stack $OPERATION complete: $PROJECT_NAME" -d "$MSG"
  fi
elif [ "$OPERATION" = "gitdeploy" ] && [ $RC -eq "$GIT_DEPLOY_EXIT_SKIPPED" ]; then
  # An automatic deploy that no longer applied changed nothing; the scheduled check
  # that started it notifies, if anything needs saying, at its next pass.
  composeLogger "栈 '$PROJECT_NAME'（$OPERATION）已跳过：该自动部署已不再适用。" info compose daemon
else
  # Include last few lines of output in the notification for quick diagnosis
  TAIL=$(tail -n 10 "$LOG_FILE" 2>/dev/null | tr -cd '[:print:]\n\t')
  MSG="Stack '$PROJECT_NAME' ($OPERATION) failed (exit $RC). Recent output: $TAIL"
  composeLogger "$MSG" error compose
  if [ -x "$NOTIFY" ]; then
    "$NOTIFY" -e 'Compose Manager' -s "Stack $OPERATION failed: $PROJECT_NAME" -d "$MSG" -i 'warning'
  fi
fi

exit $RC
