/* Shared-source notices are advisory; they do not establish operation ownership. */
function parseEditorSourceResponse(data) {
    return typeof data === 'string' ? JSON.parse(data) : data;
}

function rememberEditorSourceRevision(response) {
    if (!editorModal.sourceRevisions) editorModal.sourceRevisions = Object.create(null);
    if (response && response.fileName && response.revision) editorModal.sourceRevisions[response.fileName] = response.revision;
    Object.keys(response && response.revisions || {}).forEach(function(path) {
        editorModal.sourceRevisions[path] = response.revisions[path];
    });
}

function editorSharedSourceText(response) {
    var lines = (response.shared || []).map(function(entry) {
        return entry.path + ' 还被以下栈使用：' + entry.stacks.join(', ');
    });
    if ((response.incomplete || []).length) {
        lines.push('无法检查以下栈的共享情况：' + response.incomplete.join(', ') + '。');
    }
    lines.push('保存会更改共享源文件，而不仅仅是当前栈。正在运行的容器不会自动重建。');
    return lines.join('\n');
}

var editorSharedSourceLoad = 0;
function loadEditorSharedSources(project) {
    var owner = ++editorSharedSourceLoad;
    $('#editor-shared-sources').hide();
    $.post(caURL, { action: 'getSharedStackSources', script: project }).done(function(data) {
        if (editorModal.currentProject !== project || owner !== editorSharedSourceLoad) return;
        try {
            var response = parseEditorSourceResponse(data);
            if (!response || response.result !== 'success') throw new Error(response && response.message || '服务器响应无效。');
            $('#editor-shared-sources-dismissed').prop('checked', response.dismissed);
            $('#editor-shared-sources-message').text(editorSharedSourceText(response)).toggle(!response.dismissed);
            $('#editor-shared-sources').toggle(response.dismissed || response.shared.length > 0 || response.incomplete.length > 0);
        } catch (error) {
            swal({ title: '共享文件检查失败', text: error.message, type: 'error' });
        }
    }).fail(function() {
        if (editorModal.currentProject === project && owner === editorSharedSourceLoad) swal({ title: '共享文件检查失败', text: '无法检查共享文件。', type: 'error' });
    });
}

function setEditorSharedSourceWarning(dismissed) {
    var project = editorModal.currentProject;
    $.post(caURL, { action: 'setSharedSourceWarning', script: project, dismissed: dismissed ? '1' : '0' })
        .done(function(data) {
            try {
                var response = parseEditorSourceResponse(data);
                if (!response || response.result !== 'success') throw new Error(response && response.message || '服务器响应无效。');
                if (editorModal.currentProject === project) loadEditorSharedSources(project);
            } catch (error) {
                if (editorModal.currentProject === project) $('#editor-shared-sources-dismissed').prop('checked', !dismissed);
                swal({ title: '保存偏好失败', text: error.message, type: 'error' });
            }
        }).fail(function() {
            if (editorModal.currentProject === project) $('#editor-shared-sources-dismissed').prop('checked', !dismissed);
            swal({ title: '保存偏好失败', text: '无法保存警告偏好。', type: 'error' });
        });
}

function postEditorSourceSave(payload) {
    var deferred = $.Deferred();
    var revision = Object.prototype.hasOwnProperty.call(payload, 'expectedRevision')
        ? payload.expectedRevision : (editorModal.sourceRevisions || {})[payload.expectedPath];
    if (!revision || (Object.prototype.hasOwnProperty.call(payload, 'expectedComposeRevision') && !payload.expectedComposeRevision)) {
        deferred.resolve(JSON.stringify({ result: 'error', message: '文件版本尚未加载。请先复制你的修改，再重新打开编辑器。' }));
        return deferred.promise();
    }
    payload.expectedRevision = revision;
    function send(confirmed) {
        $.post(caURL, payload).done(function(data) {
            var response;
            try {
                response = parseEditorSourceResponse(data);
            } catch (_error) {
                // Legacy successful saves return "<path> saved", not JSON.
                deferred.resolve(data);
                return;
            }
            if (!response || response.errorCode !== 'shared_source_confirmation') {
                deferred.resolve(data);
                return;
            }
            if (editorModal.currentProject !== payload.script) {
                deferred.resolve(JSON.stringify({ result: 'error', message: '编辑器已更改。请重新打开该栈后再保存。' }));
                return;
            }
            if (confirmed) {
                deferred.resolve(JSON.stringify({ result: 'error', message: '确认期间共享源文件已更改。请检查后重新保存。' }));
                return;
            }
            swal({
                title: '保存共享源文件？',
                text: '<div style="white-space:pre-wrap;text-align:left;">' + composeEscapeHtml(editorSharedSourceText(response)) + '</div>'
                    + '<label><input id="shared-source-confirm-dismiss" type="checkbox"> 此栈不再显示共享文件警告</label>',
                html: true, type: 'warning', showCancelButton: true,
                confirmButtonText: '保存共享文件', cancelButtonText: '取消', closeOnConfirm: false
            }, function(accepted) {
                if (editorModal.currentProject !== payload.script) accepted = false;
                if (!accepted) {
                    deferred.resolve(JSON.stringify({ result: 'error', message: '已取消保存。未保存的更改已保留。' }));
                    return;
                }
                var dismiss = $('#shared-source-confirm-dismiss').prop('checked');
                swal.close();
                payload.sharedConfirmation = response.confirmation;
                if (!dismiss) { send(true); return; }
                $.post(caURL, { action: 'setSharedSourceWarning', script: payload.script, dismissed: '1' })
                    .done(function(preferenceData) {
                        try {
                            var preference = parseEditorSourceResponse(preferenceData);
                            if (!preference || preference.result !== 'success') throw new Error(preference && preference.message || '无法保存警告偏好。');
                            if (editorModal.currentProject === payload.script) loadEditorSharedSources(payload.script);
                            send(true);
                        } catch (error) {
                            deferred.resolve(JSON.stringify({ result: 'error', message: error.message }));
                        }
                    }).fail(function() { deferred.reject(); });
            });
        }).fail(function() { deferred.reject(); });
    }
    send(false);
    return deferred.promise();
}
