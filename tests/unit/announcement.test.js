import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANNOUNCEMENT_DISMISSED_KEY, announcementHash, readDismissedHash, dismissAnnouncement, shouldShowAnnouncement,
} from '../../src/services/announcement.js';

/**
 * B54 远程公告关闭记忆单测（设计档 1.2 / 2 / §6 边界行）：
 * 指纹 = sha256Hex 复用（空串摘要钉死等同于 NIST 向量）· 判定三态 · 内容变 ⇒ 再出 ·
 * localStorage 缺席 / 读抛错 ⇒ fail-open（按未关过处理，不炸）。
 */

/** 替换 globalThis.localStorage 并返回还原函数（本环境无该全局；有则用描述符还原） */
function withStorage(storage) {
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  return () => {
    if (desc) Object.defineProperty(globalThis, 'localStorage', desc);
    else delete globalThis.localStorage;
  };
}

/** 最小 localStorage 桩（只有公告用到的两个方法） */
function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => void map.set(k, String(v)) };
}

test('announcementHash：64 位小写 hex · 同文本同值 · 空串等同 NIST 空摘要', () => {
  const h = announcementHash('今晚 22:00 停机维护');
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(announcementHash('今晚 22:00 停机维护'), h, '同文本指纹稳定');
  assert.equal(announcementHash('维护通知'), announcementHash('维护通知'), '跨调用一致');
  assert.notEqual(announcementHash('维护通知'), announcementHash('维护通知!'), '改一个字符指纹即变（条目③后半）');
  // 复用 sha256Hex（空串摘要 = e3b0c442…）⇒ 不是手写串哈希
  assert.equal(announcementHash(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('判定三态：无记录 ⇒ 出；关过 ⇒ 同文案不出、改一个字符再出；空文本永不出', () => {
  const restore = withStorage(memoryStorage());
  try {
    const A = '今晚 22:00 停机维护';
    assert.equal(readDismissedHash(), null, '初始无记录');
    assert.equal(shouldShowAnnouncement(A), true, '没关过 ⇒ 显示');
    assert.equal(shouldShowAnnouncement(''), false, '字段删除 / 置空 ⇒ 不显示（条目④）');

    dismissAnnouncement(A);
    assert.equal(readDismissedHash(), announcementHash(A), '值 = 内容指纹');
    assert.match(readDismissedHash(), /^[0-9a-f]{64}$/);
    assert.equal(shouldShowAnnouncement(A), false, '同内容关过不再出现（条目③前半）');
    assert.equal(shouldShowAnnouncement('今晚 23:00 停机维护'), true, '内容变 ⇒ 重新出现（条目③后半）');
  } finally {
    restore();
  }
});

test('localStorage 缺席 ⇒ fail-open：按未关过处理，dismiss 不抛', () => {
  const restore = withStorage(undefined);
  try {
    assert.equal(readDismissedHash(), null);
    assert.equal(shouldShowAnnouncement('维护通知'), true);
    assert.doesNotThrow(() => dismissAnnouncement('维护通知'));
    assert.equal(shouldShowAnnouncement('维护通知'), true, '写不成 ⇒ 下次仍显示（去重降级）');
  } finally {
    restore();
  }
});

test('localStorage 读写抛错 ⇒ fail-open：读按 null、写不抛、判定照常出，且 console.error 有痕迹', () => {
  const restore = withStorage({
    getItem: () => { throw new Error('SecurityError'); },
    setItem: () => { throw new Error('QuotaExceededError'); },
  });
  const origError = console.error;
  const traces = [];
  console.error = (...args) => void traces.push(args[0]);
  try {
    assert.equal(readDismissedHash(), null, '读抛错 ⇒ 未关过');
    assert.equal(traces.length, 1, '读失败留 console 痕迹（fail-open 不静默吞）');
    assert.equal(shouldShowAnnouncement('维护通知'), true);
    assert.equal(traces.length, 2, '判定内的读同样留痕迹');
    assert.doesNotThrow(() => dismissAnnouncement('维护通知'), '写抛错不冒泡');
    assert.equal(traces.length, 3, '写失败留 console 痕迹');
    assert.equal(shouldShowAnnouncement('维护通知'), true, '写不成 ⇒ 下次仍显示（去重降级）');
  } finally {
    console.error = origError;
    restore();
  }
});

test('键名与先例同前缀：sv.announcementDismissed', () => {
  assert.equal(ANNOUNCEMENT_DISMISSED_KEY, 'sv.announcementDismissed');
});
