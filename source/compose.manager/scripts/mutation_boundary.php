<?php

declare(strict_types=1);

require_once dirname(__DIR__) . '/include/StackMutationGuard.php';

try {
    if ($argc !== 4 || !in_array($argv[3], ['create', 'renew'], true)) {
        throw new InvalidArgumentException('需要规范的项目名、栈文件夹和待处理策略。');
    }
    StackMutationGuard::mutationBoundary($argv[1], $argv[2], $argv[3] === 'create');
} catch (Throwable $e) {
    fwrite(STDERR, '无法记录栈变更：' . $e->getMessage() . PHP_EOL);
    exit(1);
}
