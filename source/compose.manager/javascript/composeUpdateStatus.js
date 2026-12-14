function composeUpdatePresentation(container) {
    if (container.oneOff) {
        return { label: '作业', icon: 'clock-o', color: 'grey-text', detail: '一次性 Compose 作业不是更新目标。' };
    }
    if (container.isPinned) {
        return { label: '已固定', icon: 'thumb-tack', color: 'cyan-text', detail: '镜像已固定到某个 digest。' };
    }
    var states = {
        'current': ['已是最新', 'check', 'green-text', '容器与已检查的目标一致。'],
        'download-required': ['有可用更新', 'cloud-download', 'orange-text', '远程有更新的镜像，需要下载。'],
        'ready-to-apply': ['已下载', 'hdd-o', 'orange-text', '已检查的替代应用镜像已在本地，但此容器尚未用它重建。'],
        'rebuild-required': ['需重建', 'wrench', 'orange-text', '应用必须用更新的基础镜像重建，仅下载基础镜像还不够。'],
        'unknown': ['未检查', 'question-circle', 'grey-text', '就绪状态未知。请运行“检查更新”获取最新结果。']
    };
    var state = container.updateReadiness || 'unknown';
    if (!container.updateReadiness && container.updateStatus === 'up-to-date') state = 'current';
    var value = Object.prototype.hasOwnProperty.call(states, state) ? states[state] : states.unknown;
    if (state === 'unknown' && container.hasUpdate) {
        value = ['待确认', 'flash', 'orange-text', '已检测到更新，但尚未确认下载/构建就绪状态。'];
    }
    if (state === 'current' && container.updateKind === 'build-base') {
        value = ['已是最新', 'check', 'green-text', '应用已包含已检查的基础镜像层。本地源码改动不在检查范围内。'];
    }
    return { label: value[0], icon: value[1], color: value[2], detail: value[3] };
}

function composeUpdateBadge(container) {
    return composeUpdatePresentationBadge(composeUpdatePresentation(container));
}

function composeUpdatePresentationBadge(presentation) {
    return '<span class="' + presentation.color + '" style="white-space:nowrap;" title="' +
        presentation.detail + '" aria-label="' + presentation.label + '：' + presentation.detail +
        '"><i class="fa fa-' + presentation.icon + ' fa-fw" aria-hidden="true"></i> ' + presentation.label + '</span>';
}

function composeStackUpdatePresentation(containers) {
    containers = (containers || []).filter(function(container) { return !container.oneOff; });
    var counts = {};
    var pending = [];
    containers.forEach(function(container) {
        var presentation = composeUpdatePresentation(container);
        counts[presentation.label] = (counts[presentation.label] || 0) + 1;
        if (container.hasUpdate && !container.isPinned) pending.push(presentation);
    });
    var detail = Object.keys(counts).map(function(label) {
        return counts[label] + ' ' + label.toLowerCase();
    }).join('; ');
    var result;
    if (pending.length === 1) {
        result = Object.assign({}, pending[0]);
    } else if (pending.length > 1) {
        result = { label: pending.length + ' 个更新', icon: 'flash', color: 'orange-text' };
    } else if (counts['未检查'] || containers.length === 0) {
        result = { label: counts['未检查'] ? counts['未检查'] + ' 个未检查' : '未检查', icon: 'question-circle', color: 'grey-text' };
    } else if (counts['已固定'] === containers.length) {
        result = { label: '全部已固定', icon: 'thumb-tack', color: 'cyan-text' };
    } else {
        result = { label: '已是最新', icon: 'check', color: 'green-text' };
    }
    result.detail = detail || '没有已检查的容器。';
    result.hasUpdate = pending.length > 0;
    result.needsCheck = !!counts['未检查'] || containers.length === 0;
    return result;
}
