(function () {
    'use strict';
    var session = window.composeTerminalSession;
    if (!session) return;
    var background = document.getElementById('terminal-background');
    var stop = document.getElementById('terminal-stop');
    var done = document.getElementById('done-btn');
    var detach = document.getElementById('terminal-detach');
    var followLogs = window.composeTerminalFollow === true;
    var detaching = false;
    var detachUntil = 0;
    var detachError = '';
    var modal = window.top.Shadowbox;
    var pendingClose = window.top.composeTerminalPendingClose;
    if (modal && pendingClose && pendingClose.session === session && modal.close === pendingClose.guard) {
        modal.close = pendingClose.originalClose;
        window.top.composeTerminalPendingClose = null;
    }
    var originalClose = modal && modal.close;
    var guardedClose;
    var status = document.getElementById('terminal-status');
    var completed = false;
    var stopping = false;
    var disposed = false;
    var timer;
    var frame = document.getElementById('ttyd-frame');
    var output = document.getElementById('terminal-output');
    var connection = document.getElementById('terminal-connection');
    var retry = document.getElementById('terminal-retry');
    var attempts = 0;
    var connecting = false;
    var viewerAttempted = false;
    var attached = false;
    var waitingUntil = 0;
    var outputTimer;
    var outputOffset = 0;
    var outputGeneration = 0;
    var rawOutput = '';
    var decoder = new TextDecoder();
    var controllers = new Set();
    var fallback = false;
    var outputEpoch = 0;
    var stopEffects = {
        up: '此次 Up 以分离模式（-d）运行。取消会中断准备或启动；不会执行 Stop 或 Down。容器可能已经创建或启动，并可能继续运行。',
        down: '这会中断 Down。已移除的容器和网络不会恢复；其余资源可能仍然存在。',
        stop: '这会中断停止栈的操作。已停止的容器保持停止；其他容器可能仍在运行。',
        pull: '这会中断镜像下载。已下载的镜像会保留；此操作不会重建或停止容器。',
        update: '这会中断更新。镜像可能已经拉取或构建，容器可能已经停止或重建。栈可能只更新了一部分。',
        gitdeploy: '这会中断 Git 部署。仓库文件可能已经更改，容器可能已经停止或重建。栈可能只部署了一部分。'
    };
    var stopWarning = '停止此命令？\n\n' +
        (followLogs ? '此次 Up 处于附着状态。停止它可能会停止栈的容器。如需让容器继续运行，请改用“分离”。' : stopEffects[window.composeTerminalCommand] ||
            '取消会中断当前操作。根据命令不同，容器可能会被停止或只完成部分更改。') +
        (window.composeTerminalBulk ? '\n\n这适用于整个批次：当前操作会被中断，其余排队的操作会被取消。已完成的操作不会撤销。' : '') +
        '\n\n不跟踪确切的执行阶段。已做出的更改不会撤销。之后请检查栈的状态。';

    function closeViewer() {
        dispose();
        if (originalClose) originalClose.call(modal);
    }

    async function detachViewer() {
        if (completed) { closeViewer(); return; }
        if (detaching || disposed) return;
        detaching = true;
        detachUntil = Date.now() + 10000;
        detachError = '';
        if (detach) detach.disabled = true;
        stop.disabled = true;
        status.textContent = '正在从日志分离...';
        try {
            var result = await request('detachTerminalSession');
            if (!disposed) render(result.session);
        } catch (error) {
            if (disposed) return;
            detaching = false;
            detachError = '无法分离：' + error.message + ' 命令未被停止。';
            status.textContent = detachError;
        }
    }

    async function request(action, extra) {
        var controller = new AbortController();
        controllers.add(controller);
        var timeout = setTimeout(function () { controller.abort(); }, action === 'connectTerminalViewer' ? 12000 : 10000);
        try {
            var token = window.top.csrf_token;
            if (typeof token !== 'string' || !token) throw new Error('页面 CSRF 令牌不可用，请重新加载 Compose 页面。');
            var response = await fetch('/plugins/compose.manager/include/Exec.php', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams(Object.assign({ action: action, session: session, csrf_token: token }, extra)),
                signal: controller.signal
            });
            if (!response.ok) throw new Error('HTTP ' + response.status);
            var result = await response.json();
            if (result.result !== 'success') throw new Error(result.message || '终端响应无效。');
            return result;
        } finally {
            clearTimeout(timeout);
            controllers.delete(controller);
        }
    }

    function plainOutput(text) {
        text = text.replace(/\x1b\][^\x07]*?(?:\x07|\x1b\\)/g, '')
            .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
            .replace(/\x1b(?:\[[0-?]*[ -/]*|\][^\x07]*)?$/g, '');
        var lines = [];
        var line = [];
        var cursor = 0;
        for (var ch of text) {
            if (ch === '\n') { lines.push(line.join('')); line = []; cursor = 0; }
            else if (ch === '\r') cursor = 0;
            else if (ch === '\b') cursor = Math.max(0, cursor - 1);
            else if (ch === '\t' || ch >= ' ' && ch !== '\x7f') {
                line[cursor] = ch;
                cursor++;
            }
        }
        return lines.concat(line.join('')).join('\n');
    }

    async function pollOutput() {
        if (disposed || !fallback) return;
        var epoch = outputEpoch;
        var more = false;
        var finished = false;
        try {
            var result = await request('getTerminalOutput', { offset: String(outputOffset), generation: String(outputGeneration) });
            if (disposed || !fallback || epoch !== outputEpoch) return;
            var chunk = result.output;
            if (!chunk || typeof chunk.data !== 'string' || !Number.isInteger(chunk.offset) ||
                !Number.isInteger(chunk.generation) || typeof chunk.reset !== 'boolean' || typeof chunk.remaining !== 'boolean') {
                throw new Error('命令输出响应无效。');
            }
            if (chunk.reset) { rawOutput = ''; decoder = new TextDecoder(); }
            var bytes = Uint8Array.from(atob(chunk.data), function (ch) { return ch.charCodeAt(0); });
            rawOutput = (rawOutput + decoder.decode(bytes, { stream: true })).slice(-1048576);
            outputOffset = chunk.offset;
            outputGeneration = chunk.generation;
            var nearBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 40;
            output.textContent = plainOutput(rawOutput);
            if (nearBottom) output.scrollTop = output.scrollHeight;
            more = chunk.remaining;
            render(result.session);
            finished = result.session.state === 'completed' && !more;
        } catch (error) {
            if (!disposed && fallback && epoch === outputEpoch) connection.textContent = '无法读取已保存的输出：' + error.message + ' 正在重试...';
        }
        if (!disposed && fallback && epoch === outputEpoch && !finished) outputTimer = setTimeout(pollOutput, more ? 0 : 1000);
    }

    function showFallback(message) {
        frame.hidden = true;
        frame.removeAttribute('src');
        output.hidden = false;
        retry.hidden = false;
        connection.textContent = message + ' 改为显示已保存的输出。';
        if (!fallback) {
            fallback = true;
            outputEpoch++;
            pollOutput();
        }
    }

    async function connectViewer() {
        if (disposed || connecting || !frame || attempts >= 3) return;
        connecting = true;
        attached = false;
        waitingUntil = 0;
        attempts++;
        retry.disabled = true;
        connection.textContent = '正在连接实时终端（第 ' + attempts + ' 次尝试，共 3 次）...'
            + (fallback ? ' 已保存的输出仍可查看。' : '');
        try {
            var replaceViewer = viewerAttempted;
            viewerAttempted = true;
            var result = await request('connectTerminalViewer', { retry: replaceViewer ? '1' : '0' });
            if (disposed) return;
            if (!result.viewer || result.viewer.ready !== true) throw new Error('实时查看器连接尚未就绪。');
            frame.src = window.composeTerminalUrl + '?attempt=' + attempts + '&time=' + Date.now();
            frame.hidden = false;
            output.hidden = true;
            fallback = false;
            outputEpoch++;
            clearTimeout(outputTimer);
            waitingUntil = Date.now() + 10000;
        } catch (error) {
            if (disposed) return;
            showFallback('无法连接到实时终端。 ' + error.message);
        } finally {
            connecting = false;
            if (!disposed) retry.disabled = false;
        }
    }

    function render(receipt) {
        if (!receipt || !['queued', 'running', 'completed'].includes(receipt.state) ||
            receipt.state === 'completed' && !Number.isInteger(receipt.exitCode)) {
            throw new Error('终端会话记录无效。');
        }
        if (completed && receipt.state !== 'completed') return;
        completed = receipt.state === 'completed';
        followLogs = followLogs || receipt.followLogs === true;
        background.hidden = completed || followLogs;
        stop.hidden = completed;
        done.hidden = !completed;
        stop.disabled = stopping || detaching || receipt.state !== 'running';
        if (detach) {
            detach.hidden = completed || !followLogs;
            detach.disabled = detaching || stopping || receipt.detachReady !== true;
        }
        if (completed && detaching) {
            detaching = false;
            if (receipt.exitCode === 0) { closeViewer(); return; }
            detachError = '';
        }
        if (detaching && Date.now() >= detachUntil) {
            detaching = false;
            detachError = '10 秒内未确认分离。命令未被停止。请保持此查看器打开并检查输出。';
            if (detach) detach.disabled = receipt.detachReady !== true;
            stop.disabled = stopping || receipt.state !== 'running';
        }
        status.textContent = completed
            ? (receipt.exitCode === 0 ? '命令已完成。' : '命令已结束，退出码为 ' + receipt.exitCode + '。请查看输出。')
            : (detaching ? '正在从日志分离...' : detachError || (stopping ? '正在停止命令...' :
                followLogs ? (receipt.detachReady === true ? '正在跟随栈日志。“分离”会关闭此会话，但不会停止容器。' :
                    '正在启动或跟随日志。当 Compose 显示 d Detach 时，原生分离功能可用；旧版本可能不支持。') :
                    '关闭此查看器后，命令会继续运行。'));
    }

    async function poll() {
        try {
            var result = await request('getTerminalSession');
            if (disposed) return;
            render(result.session);
            if (disposed) return;
            if (frame && !connecting) {
            if (waitingUntil && (result.session.viewerConnected === true ||
                completed && result.session.viewerViewed === true)) {
                attached = true;
                waitingUntil = 0;
                connection.textContent = '实时终端已连接。';
                retry.hidden = true;
            } else if (waitingUntil && Date.now() >= waitingUntil ||
                attached && !completed && result.session.viewerConnected === false) {
                attached = false;
                waitingUntil = 0;
                showFallback('无法连接到实时终端。');
            }
            if (!attached && !waitingUntil && attempts < 3) connectViewer();
            }
        } catch (error) {
            if (!completed) {
                if (detaching && Date.now() >= detachUntil) {
                    detaching = false;
                    detachError = '无法确认分离。命令未被停止。 ';
                }
                status.textContent = detachError + '无法检查命令状态：' + error.message + ' 正在重试...';
                stop.disabled = true;
            }
        }
        if (!disposed && (!completed || frame && (!attached && (connecting || waitingUntil || attempts < 3)))) timer = setTimeout(poll, 1000);
    }

    background.addEventListener('click', closeViewer);
    done.addEventListener('click', closeViewer);
    if (detach) detach.addEventListener('click', detachViewer);
    stop.addEventListener('click', async function () {
        if (completed || stopping || detaching || !window.confirm(stopWarning)) return;
        stopping = true;
        stop.disabled = true;
        status.textContent = '正在停止命令...';
        try {
            var result = await request('stopTerminalSession');
            if (!disposed) render(result.session);
        } catch (error) {
            if (!completed) {
                stopping = false;
                status.textContent = '无法停止命令：' + error.message;
            }
        }
    });
    function dispose() {
        disposed = true;
        clearTimeout(timer);
        clearTimeout(outputTimer);
        controllers.forEach(function (controller) { controller.abort(); });
        if (modal && modal.close === guardedClose) modal.close = originalClose;
    }
    if (retry) retry.addEventListener('click', function () {
        if (connecting) return;
        attempts = 0;
        connectViewer();
        clearTimeout(timer);
        timer = setTimeout(poll, 1000);
    });
    window.addEventListener('pagehide', dispose);
    if (followLogs && modal && originalClose) {
        guardedClose = function () {
            if (completed) closeViewer();
            else detachViewer();
        };
        modal.close = guardedClose;
        background.hidden = true;
    }
    poll();
}());
