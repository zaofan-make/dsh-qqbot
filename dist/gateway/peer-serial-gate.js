export function createPeerSerialGate() {
    const tails = new Map();
    return {
        run(key, fn) {
            const prev = tails.get(key) ?? Promise.resolve();
            // 前一条无论是成功还是失败，下一条都要跑（失败信息由它自己的调用方处理）
            const run = prev.then(() => fn());
            // 尾指针永远是一个「不会 reject」的 Promise，避免 unhandledRejection
            const tail = run.then(() => undefined, () => undefined);
            tails.set(key, tail);
            void tail.then(() => {
                // ★ 身份比对：只有自己还是当前尾指针时才清理
                if (tails.get(key) === tail)
                    tails.delete(key);
            });
            return run;
        },
        size() {
            return tails.size;
        },
    };
}
//# sourceMappingURL=peer-serial-gate.js.map