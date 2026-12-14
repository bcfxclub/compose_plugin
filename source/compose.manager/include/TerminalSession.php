<?php

require_once __DIR__ . '/UiOperation.php';

/**
 * Wait for ttyd UNIX socket to exist.
 *
 * @param string $socketName Base name of socket file (without path)
 * @param int $timeoutMs How long to wait in milliseconds (default 2000)
 * @param int $intervalMs Poll interval in milliseconds (default 100)
 * @return bool True if socket existed within timeout, false otherwise
 */
function waitForTtydSocket($socketName, $timeoutMs = 2000, $intervalMs = 100, $tmpDir = COMPOSE_TTYD_SOCKET_DIR)
{
    $socketPath = rtrim($tmpDir, '/') . "/$socketName.sock";
    if ($timeoutMs < 0 || $intervalMs <= 0) {
        throw new InvalidArgumentException('终端就绪等待超时时间无效。');
    }
    $deadline = hrtime(true) + $timeoutMs * 1000000;
    for ($i = 0; ; $i++) {
        clearstatcache(true, $socketPath);
        if (file_exists($socketPath)) {
            composeLogger("ttyd 套接字已就绪：$socketPath", ['socket' => $socketPath, 'attempt' => $i], 'user', 'debug', 'ttyd');
            return true;
        }
        $remaining = $deadline - hrtime(true);
        if ($remaining <= 0) break;
        usleep((int) min($intervalMs * 1000, max(1, ceil($remaining / 1000))));
    }
    composeLogger("ttyd 套接字等待超时：$socketPath", ['socket' => $socketPath, 'timeoutMs' => $timeoutMs], 'user', 'warning', 'ttyd');
    return false;
}

/**
 * @return array<string, mixed>
 */
function composeReadTerminalSession(string $id): array
{
    $file = composeUiOperationFile('terminal-session', $id);
    if (!is_file($file)) {
        throw new RuntimeException('终端会话不可用。');
    }
    $session = json_decode((string) file_get_contents($file), true);
    if (!is_array($session) || !in_array($session['state'] ?? '', ['queued', 'running', 'completed'], true)) {
        throw new RuntimeException('终端会话记录无效。');
    }
    if (($session['followLogs'] ?? false) === true) {
        $session['detachReady'] = is_file($file . '.detach-ready');
    }
    return $session;
}

function composeStopTerminalSession(string $id): void
{
    $session = composeReadTerminalSession($id);
    if ($session['state'] === 'completed') {
        return;
    }
    if ($session['state'] !== 'running' || !is_int($session['pid'] ?? null) || $session['pid'] < 2) {
        throw new RuntimeException('命令尚未启动，请稍后重试。');
    }
    $pid = composeTerminalProcessId($id, $session);
    exec('/bin/kill -TERM -- ' . $pid . ' 2>&1', $output, $code);
    if ($code !== 0) {
        throw new RuntimeException('无法停止终端命令：' . implode("\n", $output));
    }
}

/** @param array<string, mixed> $session */
function composeTerminalProcessId(string $id, array $session): int
{
    $pid = $session['pid'] ?? null;
    if (!is_int($pid) || $pid < 2) throw new RuntimeException('命令进程记录无效。');
    $stat = @file_get_contents("/proc/$pid/stat");
    $command = @file_get_contents("/proc/$pid/cmdline");
    if ($stat === false || $command === false) {
        throw new RuntimeException('命令已退出，请刷新其状态。');
    }
    $fields = explode(' ', substr($stat, strrpos($stat, ')') + 2));
    $arguments = explode("\0", $command);
    if (($fields[2] ?? '') !== (string) $pid || ($fields[3] ?? '') !== (string) $pid
        || ($fields[19] ?? '') !== ($session['started'] ?? '')
        || !in_array(dirname(__DIR__) . '/scripts/compose_terminal_session.sh', $arguments, true)
        || !in_array(composeUiOperationFile('terminal-session', $id), $arguments, true)) {
        throw new RuntimeException('终端进程标识已变化；拒绝控制它。');
    }
    return $pid;
}

function composeDetachTerminalSession(string $id): void
{
    $session = composeReadTerminalSession($id);
    if (($session['followLogs'] ?? false) !== true) {
        throw new RuntimeException('此命令不是附着的日志会话。');
    }
    if ($session['state'] === 'completed') return;
    if ($session['state'] !== 'running') throw new RuntimeException('命令仍在启动，请稍后尝试分离。');
    composeTerminalProcessId($id, $session);
    $file = composeUiOperationFile('terminal-session', $id);
    if (!is_file($file . '.detach-ready')) {
        throw new RuntimeException('Compose 尚未显示原生分离功能。请保持查看器打开；此 Compose 版本可能不支持该功能。');
    }
    $lock = fopen($file . '.detach.lock', 'c+');
    if ($lock === false) throw new RuntimeException('无法打开分离锁。');
    try {
        if (!flock($lock, LOCK_EX | LOCK_NB)) throw new RuntimeException('另一个分离请求正在进行。');
        if (is_file($file . '.detach-requested')) return;
        if (is_link($file . '.input') || filetype($file . '.input') !== 'fifo') {
            throw new RuntimeException('自有终端输入不可用。');
        }
        $input = fopen($file . '.input', 'r+');
        if ($input === false) throw new RuntimeException('无法打开自有终端输入。');
        try {
            if (!stream_set_blocking($input, false)) throw new RuntimeException('无法配置自有终端输入。');
            composeTerminalProcessId($id, composeReadTerminalSession($id));
            if (file_put_contents($file . '.detach-requested', 'requested', LOCK_EX) === false) {
                throw new RuntimeException('无法记录分离请求。');
            }
            if (fwrite($input, 'd') !== 1 || !fflush($input)) {
                if (!unlink($file . '.detach-requested')) throw new RuntimeException('无法清除失败的分离请求。');
                throw new RuntimeException('无法发送原生分离。命令未被停止。');
            }
        } finally {
            fclose($input);
        }
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

/**
 * @param array<string, string> $operations
 */
function composeEchoTerminalSession(string $command, array $operations, bool $debug, string $logFile = '', string $action = '', bool $followLogs = false): void
{
    $accepted = false;
    try {
        $url = composeStartTerminalSession($command, $operations, $debug, $logFile, $accepted, $followLogs);
        if ($followLogs) $url .= '&follow=1';
        $url .= '&command=' . rawurlencode($action) . '&bulk=' . (count($operations) > 1 ? '1' : '0');
        echo json_encode(['url' => $url, 'operations' => $operations]);
    } catch (RuntimeException $error) {
        composeLogger('无法打开受管终端', ['message' => $error->getMessage()], 'user', 'error', 'operation');
        if ($accepted) {
            echo json_encode(['background' => true, 'warning' => true, 'message' => $error->getMessage(), 'operations' => $operations]);
        } else {
            foreach ($operations as $project => $id) {
                composeFailQueuedUiOperation(composeUiOperationFile($project, $id));
            }
            echo json_encode(['error' => 'terminal', 'message' => $error->getMessage(), 'operations' => $operations]);
        }
    }
}

/**
 * Start the command independently of ttyd. The terminal only follows its output.
 *
 * @param array<string, string> $operations
 */
function composeStartTerminalSession(string $command, array $operations, bool $debug, string $logFile = '', bool &$accepted = false, bool $followLogs = false): string
{
    // Use the same private directory and unguessable identifiers as operation receipts.
    $id = composeCreateUiOperation('terminal-session');
    $file = composeUiOperationFile('terminal-session', $id);
    $output = $file . '.log';
    if (file_put_contents($output, '') === false || !chmod($output, 0600)) {
        composeFailQueuedUiOperation($file);
        throw new RuntimeException('无法创建终端输出日志。');
    }
    $args = ['setsid', 'bash', dirname(__DIR__) . '/scripts/compose_terminal_session.sh', $file, $command, $logFile];
    if ($followLogs) $args[] = '--follow-logs';
    foreach ($operations as $project => $operationId) {
        $args[] = composeUiOperationFile($project, $operationId);
    }
    $launch = implode(' ', array_map('escapeshellarg', $args));
    $url = '/plugins/compose.manager/include/ShowTtyd.php?done=1&socket=compose_action_' . $id . '&session=' . $id;
    if (defined('COMPOSE_SKIP_TTYD_EXEC') && COMPOSE_SKIP_TTYD_EXEC) {
        composeLogger('测试模式，跳过受管终端执行：' . $launch, null, 'user', 'debug', 'ttyd');
        return $url;
    }
    exec($launch . ' < /dev/null > /dev/null 2>' . escapeshellarg($file . '.stderr') . ' & echo $!', $launchOutput, $launchCode);
    $pid = (int) ($launchOutput[0] ?? 0);
    if ($launchCode !== 0 || $pid < 2) {
        composeFailQueuedUiOperation($file);
        throw new RuntimeException('无法启动终端命令。');
    }
    $accepted = true;
    $session = [];
    for ($attempt = 0; $attempt < 100; $attempt++) {
        $session = composeReadTerminalSession($id);
        if ($session['state'] !== 'queued') {
            break;
        }
        usleep(20000);
    }
    if ($session['state'] === 'queued') {
        exec('/bin/kill -0 ' . $pid . ' 2>/dev/null', $unused, $alive);
        if ($alive !== 0) {
            $accepted = false;
            composeFailQueuedUiOperation($file);
            throw new RuntimeException('终端命令在确认启动前已退出，请检查服务器命令的前提条件。');
        }
        // Accepted work remains independent of viewer startup and status polling.
        return $url;
    }
    return $url;
}

/** @return array{ready: bool, connected: bool} */
function composeConnectTerminalViewer(string $id, bool $retry = false): array
{
    $session = composeReadTerminalSession($id);
    if ($session['state'] === 'queued') {
        throw new RuntimeException('命令仍在启动，正在重试实时连接。');
    }
    if ($session['state'] === 'running' && (!is_int($session['pid'] ?? null) || $session['pid'] < 2)) {
        throw new RuntimeException('命令进程记录无效。');
    }
    $file = composeUiOperationFile('terminal-session', $id);
    $socketName = 'compose_action_' . $id;
    $socket = rtrim(COMPOSE_TTYD_SOCKET_DIR, '/') . "/$socketName.sock";
    $lock = fopen($file . '.viewer.lock', 'c+');
    if ($lock === false) throw new RuntimeException('无法打开查看器启动锁。');
    try {
        if (!flock($lock, LOCK_EX | LOCK_NB)) {
            throw new RuntimeException('另一次实时连接尝试仍在进行。');
        }
        $metadata = $file . '.viewer.json';
        if (is_file($metadata)) {
            $viewer = json_decode((string) file_get_contents($metadata), true);
            if (!is_array($viewer) || !is_int($viewer['pid'] ?? null) || $viewer['pid'] < 2) {
                throw new RuntimeException('查看器进程记录无效。');
            }
            $pid = $viewer['pid'];
            $command = @file_get_contents("/proc/$pid/cmdline");
            $owned = $command !== false
                && in_array(dirname(__DIR__) . '/scripts/compose_terminal_viewer.sh', explode("\0", $command), true)
                && in_array($socket, explode("\0", $command), true);
            if ($owned && !$retry) {
                return ['ready' => waitForTtydSocket($socketName, 10000),
                    'connected' => is_file($file . '.log.connected')];
            }
            if ($owned) {
                exec('/bin/kill -TERM -- ' . $pid . ' 2>&1', $errors, $code);
                if ($code !== 0) throw new RuntimeException('无法关闭之前的查看器：' . implode("\n", $errors));
                for ($attempt = 0; $attempt < 100; $attempt++) {
                    $command = @file_get_contents("/proc/$pid/cmdline");
                    if ($command === false || $command === '') break;
                    usleep(20000);
                }
                if ($command !== false && $command !== '') {
                    throw new RuntimeException('之前的查看器仍在关闭，请稍后重试。');
                }
            }
        }
        if (file_exists($socket)) {
            throw new RuntimeException('非自有的查看器套接字已存在；拒绝替换它。');
        }
        if (is_file($file . '.log.viewed') && !unlink($file . '.log.viewed')) {
            throw new RuntimeException('无法重置实时连接确认。');
        }
        $viewer = ['bash', dirname(__DIR__) . '/scripts/compose_terminal_viewer.sh', $socket, $file . '.log',
            (string) ($session['state'] === 'running' ? $session['pid'] : 0)];
        exec(implode(' ', array_map('escapeshellarg', $viewer)) . ' < /dev/null > /dev/null 2>>'
            . escapeshellarg($file . '.stderr') . ' & echo $!', $launchOutput, $launchCode);
        $pid = (int) ($launchOutput[0] ?? 0);
        if ($launchCode !== 0 || $pid < 2) throw new RuntimeException('无法启动实时输出查看器。');
        if (file_put_contents($metadata, json_encode(['pid' => $pid]), LOCK_EX) === false) {
            throw new RuntimeException('无法保存查看器进程记录。');
        }
        return ['ready' => waitForTtydSocket($socketName, 10000),
            'connected' => is_file($file . '.log.connected')];
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

/** @return array{data: string, offset: int, generation: int, reset: bool, remaining: bool} */
function composeReadTerminalOutput(string $id, int $offset, int $generation): array
{
    composeReadTerminalSession($id);
    if ($offset < 0 || $offset > 1048576 || $generation < 0) {
        throw new InvalidArgumentException('终端输出游标无效。');
    }
    $file = composeUiOperationFile('terminal-session', $id) . '.log';
    $stream = @fopen($file, 'rb');
    if ($stream === false) throw new RuntimeException('命令输出不可用。');
    try {
        if (!flock($stream, LOCK_SH)) throw new RuntimeException('无法锁定命令输出。');
        $stat = fstat($stream);
        if ($stat === false) throw new RuntimeException('无法检查命令输出。');
        $currentGeneration = is_file($file . '.generation') ? file_get_contents($file . '.generation') : '0';
        if ($currentGeneration === false || !ctype_digit(trim($currentGeneration))) {
            throw new RuntimeException('命令输出代次无效。');
        }
        $currentGeneration = (int) trim($currentGeneration);
        $reset = $generation !== $currentGeneration || $offset > $stat['size'];
        if ($reset) $offset = 0;
        if (fseek($stream, $offset) !== 0) throw new RuntimeException('无法定位命令输出。');
        $chunk = stream_get_contents($stream, 65536);
        if ($chunk === false) throw new RuntimeException('无法读取命令输出。');
        $offset += strlen($chunk);
        return ['data' => base64_encode($chunk), 'offset' => $offset, 'generation' => $currentGeneration,
            'reset' => $reset, 'remaining' => $offset < $stat['size']];
    } finally {
        flock($stream, LOCK_UN);
        fclose($stream);
    }
}
