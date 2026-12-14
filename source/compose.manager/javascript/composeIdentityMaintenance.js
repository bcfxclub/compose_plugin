(function () {
    'use strict';

    var labels = {
        matched: '未发现不匹配',
        attention: '需要确定归属',
        blocked: '归属需要核查',
        unavailable: '无法核实',
        'no-evidence': '无运行时证据'
    };

    $(function () {
        var check = document.getElementById('compose-identity-check');
        var report = document.getElementById('compose-identity-report');
        if (!check || !report) {
            return;
        }

        function request(data) {
            return $.ajax({
                url: '/plugins/compose.manager/include/Exec.php',
                type: 'POST',
                dataType: 'json',
                data: data
            });
        }

        function showError(message) {
            report.textContent = message;
            swal('项目标识检查失败', message, 'error');
        }

        function setBusy(busy) {
            check.disabled = busy;
            report.setAttribute('aria-busy', String(busy));
            report.querySelectorAll('button').forEach(function (button) {
                button.disabled = busy;
            });
        }

        function render(identities) {
            report.replaceChildren();
            if (!identities.length) {
                report.textContent = '没有找到栈。';
                return;
            }
            var attentionCount = identities.filter(function (identity) {
                return identity.auditStatus === 'attention' || identity.auditStatus === 'blocked';
            }).length;
            var summary = document.createElement('p');
            summary.textContent = identities.length + ' 个栈已检查；' + attentionCount + ' 个需要核查归属。';
            report.appendChild(summary);
            var table = document.createElement('table');
            table.className = 'tablesorter';
            var header = table.createTHead().insertRow();
            ['栈', '项目名称', '结果', '详情 / 操作'].forEach(function (label) {
                var cell = document.createElement('th');
                cell.scope = 'col';
                cell.textContent = label;
                header.appendChild(cell);
            });
            var body = table.createTBody();
            var priority = { blocked: 0, attention: 1, unavailable: 2, 'no-evidence': 3, matched: 4 };
            identities.slice().sort(function (left, right) {
                return priority[left.auditStatus] - priority[right.auditStatus];
            }).forEach(function (identity) {
                var row = body.insertRow();
                row.insertCell().textContent = identity.displayName || identity.projectFolder;
                row.insertCell().textContent = identity.projectName;
                row.insertCell().textContent = labels[identity.auditStatus];
                var detail = row.insertCell();
                var message = document.createElement('p');
                message.textContent = identity.auditMessage;
                detail.appendChild(message);
                if (identity.canChoose && identity.auditStatus === 'attention') {
                    (identity.candidates || []).forEach(function (candidate) {
                        var button = document.createElement('button');
                        button.type = 'button';
                        button.textContent = '使用项目：' + candidate;
                        button.addEventListener('click', function () {
                            swal({
                                title: '更改已保存的项目标识？',
                                text: '将“' + candidate + '”用于“' + (identity.displayName || identity.projectFolder) +
                                    '”吗？今后的 Compose 操作将以该项目为目标。现在不会重启任何容器。',
                                type: 'warning',
                                showCancelButton: true,
                                confirmButtonText: '使用该项目'
                            }, function (confirmed) {
                                if (!confirmed) {
                                    return;
                                }
                                setBusy(true);
                                request({ action: 'setProjectIdentity', stackName: identity.projectFolder, projectName: candidate })
                                    .done(function (data) {
                                        if (!data || data.result !== 'success') {
                                            showError((data && data.message) || '保存项目标识失败。');
                                            setBusy(false);
                                            return;
                                        }
                                        runCheck();
                                    })
                                    .fail(function () {
                                        showError('无法保存项目标识。请检查连接并重新运行检查后再重试。');
                                        setBusy(false);
                                    });
                            });
                        });
                        detail.appendChild(button);
                    });
                }
            });
            report.appendChild(table);
        }

        function runCheck() {
            setBusy(true);
            report.textContent = '正在检查项目标识...';
            request({ action: 'getProjectIdentities' })
                .done(function (data) {
                    if (!data || data.result !== 'success' || !Array.isArray(data.identities) ||
                        data.identities.some(function (identity) {
                            return !identity || !Object.prototype.hasOwnProperty.call(labels, identity.auditStatus) ||
                                typeof identity.auditMessage !== 'string';
                        })) {
                        showError((data && data.message) || '项目标识报告无效。请重新运行检查。');
                        return;
                    }
                    render(data.identities);
                })
                .fail(function () {
                    showError('无法检查项目标识。请检查连接后重试。');
                })
                .always(function () {
                    setBusy(false);
                });
        }

        check.addEventListener('click', runCheck);
    });
}());
