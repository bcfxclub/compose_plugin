<?php
require_once("/usr/local/emhttp/plugins/compose.manager/include/Defines.php");
require_once("/usr/local/emhttp/plugins/compose.manager/include/Util.php");
require_once("/usr/local/emhttp/plugins/compose.manager/include/StackUpdateService.php");

$compose_root = $compose_root ?? locate_compose_root('compose.manager');

$action = isset($_POST['action']) ? $_POST['action'] : '';
$autofile = getAutoUpdateConfigFilePath();
$legacyAutofile = rtrim($plugin_root ?? '', '/') . "/autoupdate.json";

if ($autofile !== $legacyAutofile && !is_file($autofile) && is_file($legacyAutofile)) {
    $targetDir = dirname($autofile);
    if (is_dir($targetDir) || @mkdir($targetDir, 0755, true)) {
        @copy($legacyAutofile, $autofile);
    }
}

header('Content-Type: application/json');

switch ($action) {
    case 'getConfig':
        if (is_file($autofile)) {
            $raw = file_get_contents($autofile);
            $decoded = json_decode($raw, true);
            if (!is_array($decoded)) {
                echo json_encode(array());
            } else {
                echo $raw;
            }
        } else {
            echo json_encode(array());
        }
        break;
    case 'saveConfig':
        $data = isset($_POST['data']) ? $_POST['data'] : '{}';
        // basic validation
        $arr = json_decode($data, true);
        if ($arr === null && $data !== 'null') {
            http_response_code(400);
            echo json_encode(array('error' => 'JSON 无效'));
            break;
        }
        // Normalize keys: ensure top-level is array
        if (!is_array($arr)) $arr = array();
        if (!isset($arr['defaults']) || !is_array($arr['defaults'])) {
            $arr['defaults'] = array();
        }
        $arr['defaults']['parallel_limit'] = compose_get_autoupdate_parallel_limit($arr);
        // Filter top-level keys: only allow stack paths that pass isAllowedAutoUpdatePath
        // Skip validation for 'defaults' key which stores default settings
        $filtered = array();
        foreach ($arr as $stackPath => $config) {
            if ($stackPath === 'defaults' || (is_string($stackPath) && isAllowedAutoUpdatePath($stackPath))) {
                $filtered[$stackPath] = $config;
            }
        }
        // ensure directory exists (test environment may map plugin_root differently)
        $dir = dirname($autofile);
        if (!is_dir($dir)) {
            if (!mkdir($dir, 0755, true)) {
                http_response_code(500);
                echo json_encode(array('error' => '创建配置目录失败'));
                break;
            }
        }
        // Same lock as AutoUpdateRunner, so a save and a scheduled run cannot overwrite each other.
        $handle = fopen($autofile, 'c+');
        if (!$handle || !flock($handle, LOCK_EX)) {
            if ($handle) fclose($handle);
            http_response_code(500);
            echo json_encode(array('error' => '无法锁定配置文件'));
            break;
        }
        // The settings page only sends the fields it shows, so keep the stored ones it does not
        // (such as last_run, without which the runner updates the stack again).
        $existing = json_decode((string) stream_get_contents($handle), true);
        if (!is_array($existing)) $existing = array();
        foreach ($filtered as $key => $config) {
            if (is_array($config) && isset($existing[$key]) && is_array($existing[$key])) {
                $filtered[$key] = array_merge($existing[$key], $config);
            }
        }
        // Encode before truncating, so a failed encode leaves the file as it was.
        $json = json_encode($filtered, JSON_PRETTY_PRINT);
        $written = false;
        if ($json !== false) {
            ftruncate($handle, 0);
            rewind($handle);
            $written = fwrite($handle, $json);
            fflush($handle);
        }
        flock($handle, LOCK_UN);
        fclose($handle);
        if ($written === false) {
            http_response_code(500);
            echo json_encode(array('error' => '写入配置文件失败'));
            break;
        }
        echo json_encode(array('ok' => true));
        break;
    case 'installCron':
        require_once("/usr/local/emhttp/plugins/compose.manager/include/CronManager.php");
        $cronManager = composeCronManager();
        if ($cronManager->enableAutoupdate()) {
            echo json_encode(array('ok' => true));
        } else {
            http_response_code(500);
            echo json_encode(array('error' => '更新定时任务失败'));
        }
        break;
    case 'removeCron':
        require_once("/usr/local/emhttp/plugins/compose.manager/include/CronManager.php");
        $cronManager = composeCronManager();
        if ($cronManager->disableAutoupdate()) {
            echo json_encode(array('ok' => true));
        } else {
            http_response_code(500);
            echo json_encode(array('error' => '更新定时任务失败'));
        }
        break;
    case 'getCronStatus':
        require_once("/usr/local/emhttp/plugins/compose.manager/include/CronManager.php");
        $cronManager = composeCronManager();
        echo json_encode(array('installed' => $cronManager->isAutoupdateInstalled()));
        break;
    case 'runNow':
        $path = isset($_POST['path']) ? $_POST['path'] : '';
        if (!$path) {
            http_response_code(400);
            echo json_encode(array('error' => '缺少路径'));
            break;
        }
        // Security: validate path is under allowed directories
        if (!isAllowedAutoUpdatePath($path)) {
            composeLogger('已拒绝无效路径：' . sanitizeLogText($path), null, 'user', 'error', 'autoupdate');
            http_response_code(403);
            echo json_encode(array('error' => '不允许的路径'));
            break;
        }
        $composeFile = findComposeFile($path);
        if (!$composeFile) {
            http_response_code(404);
            echo json_encode(array('error' => '未找到 Compose 文件'));
            break;
        }
        // Resolve project name - always use compose-safe sanitized projectName.
        try {
            $stackInfo = StackInfo::fromComposePath($compose_root, $path);
        } catch (\Throwable $error) {
            composeLogger('已阻止手动自动更新：' . $error->getMessage(), ['path' => $path], 'user', 'warning', 'autoupdate');
            http_response_code(409);
            echo json_encode(['error' => $error->getMessage()]);
            break;
        }
        if ($stackInfo !== null) {
            if (!$stackInfo->hasResolvedIdentity()) {
                composeLogger(
                    "已阻止 '{$stackInfo->projectFolder}' 的手动自动更新：compose 项目标识尚未确定",
                    ['identity' => $stackInfo->identity->toArray()],
                    'user',
                    'warning',
                    'identity'
                );
                http_response_code(409);
                echo json_encode(array('error' => $stackInfo->getIdentityBlockReason()));
                break;
            }
            $projectName = $stackInfo->projectName;
        } else {
            $projectName = basename($path);
            if (is_file("$path/name")) {
                $projectName = trim(file_get_contents("$path/name"));
            }
            $projectName = StackInfo::sanitizeProjectString($projectName);
        }

        composeLogger("正在为以下栈手动执行自动更新：$projectName", null, 'user', 'info', 'autoupdate');

        $autoUpdateConfig = is_file($autofile) ? json_decode((string) file_get_contents($autofile), true) : array();
        $parallelLimit = compose_get_autoupdate_parallel_limit(is_array($autoUpdateConfig) ? $autoUpdateConfig : array());
        try {
            $stackInfo ??= StackInfo::fromProject(dirname(rtrim($path, '/')), basename($path));
            $cmd = StackUpdateService::automaticUpdateInvocation(
                $stackInfo,
                parse_plugin_cfg('compose.manager'),
                $parallelLimit
            );
        } catch (\Throwable $error) {
            composeLogger('已阻止手动自动更新：' . $error->getMessage(), ['path' => $path], 'user', 'warning', 'autoupdate');
            http_response_code(409);
            echo json_encode(['error' => $error->getMessage()]);
            break;
        }
        exec($cmd . " 2>&1", $output, $rc);
        echo json_encode(array('rc' => $rc, 'output' => $output));
        break;
    default:
        http_response_code(400);
        echo json_encode(array('error' => '未知操作'));
        break;
}
