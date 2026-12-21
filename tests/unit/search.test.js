import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeQuery,
  textScore,
  matchSignals,
  searchStickers,
  runSearch,
} from '../../src/services/search.js';

/** 17 字段记录（B1 schema）；vector/vectorDim/embeddingVersion 为保留字段（schema 裁决③，写 null 即可） */
function makeSticker(over = {}) {
  return {
    schemaVersion: 1,
    id: 'm:1',
    ref: { albumId: '1001', mediaStoreId: 1, relativePath: 'Pictures/x.png', displayName: 'x.png' },
    hash: null,
    mimeType: 'image/png',
    sizeBytes: 1000,
    dateAdded: 1_727_000_000_000,
    tags: [],
    description: '',
    ocr: '',
    vector: null,
    vectorDim: 4,
    embeddingVersion: null,
    status: 'done',
    lastError: null,
    annotationRev: 1,
    updatedAt: 1_727_000_000_000,
    ...over,
  };
}

/** B18：假 store 补相册行——runSearch 换 visibleStickers(store.getState()) 后无行 = fail-closed 全滤 */
const storeOf = (stickers) => ({ getState: () => ({ stickers, albums: [{ albumId: '1001', open: true }] }) });

const idsOf = (results) => results.map((r) => r.sticker.id);

// ── AC-2 四档、多 token 与检索面 ──────────────────────────────────────

test('文本得分四档：tag 全等 1.00 / tag 子串 0.85 / ocr 子串 0.80 / description 子串 0.75', () => {
  assert.equal(textScore(['皮卡丘'], makeSticker({ tags: ['皮卡丘'] })), 1.00);
  assert.equal(textScore(['鼠'], makeSticker({ tags: ['老鼠'] })), 0.85);
  assert.equal(textScore(['鼠'], makeSticker({ ocr: '米老鼠来了' })), 0.80);
  assert.equal(textScore(['鼠'], makeSticker({ description: '卡通老鼠真可爱' })), 0.75);
  assert.equal(textScore(['不存在'], makeSticker({ tags: ['老鼠'], ocr: '米老鼠', description: '老鼠' })), 0);
});

test('多 token：OR 命中、textScore 取命中 token 最大值', () => {
  const both = makeSticker({ id: 'm:1', tags: ['皮卡丘', '大象'] });
  const weak = makeSticker({ id: 'm:2', description: '一只小老鼠在跑' });
  assert.equal(textScore(['皮卡丘', '鼠'], both), 1.00, '全等档压过其他 token');
  assert.equal(textScore(['皮卡丘', '鼠'], weak), 0.75, '只命中弱 token 时取该档');
  const results = searchStickers('皮卡丘 鼠', [both, weak]);
  assert.equal(results.length, 2, 'OR：任一 token 命中即入结果');
});

test('检索面：pending / failed 不入结果（无内容字段）', () => {
  const records = [
    makeSticker({ id: 'done', tags: ['老鼠'], status: 'done' }),
    makeSticker({ id: 'pending', tags: ['老鼠'], status: 'pending' }),
    makeSticker({ id: 'failed', tags: ['老鼠'], status: 'failed' }),
  ];
  const results = searchStickers('鼠', records);
  assert.deepEqual(idsOf(results), ['done']);
});

// ── AC-2/AC-3 排序四键与次级信号（1.3 · 条目⑤）────────────────────────

test('不跨档翻越属性（合成混合集）：整列 textScore 非增、同档内 coverage/breadth 非增；低档次级全胜也不越档', () => {
  const records = [
    makeSticker({ id: 'd1', description: '一只老鼠', dateAdded: 1 }),
    makeSticker({ id: 'o1', ocr: '米老鼠', dateAdded: 2 }),
    makeSticker({ id: 's1', tags: ['老鼠'], dateAdded: 3 }),
    makeSticker({ id: 's2', tags: ['老鼠'], description: '皮卡丘来了', dateAdded: 4 }),
    makeSticker({ id: 't2', tags: ['皮卡丘'], dateAdded: 5 }),
    makeSticker({ id: 't3', tags: ['皮卡丘'], ocr: '皮卡丘', dateAdded: 6 }),
    makeSticker({ id: 't1', tags: ['皮卡丘'], description: '鼠在哪', dateAdded: 7 }),
    // 低档全胜反例：coverage 1、breadth 2 全面强于 t2（0.5/1），但档位 0.80 < 1.00 必须在后
    makeSticker({ id: 'lo', tags: ['小明'], ocr: '米老鼠在皮卡丘', description: '皮卡丘真可爱', dateAdded: 8 }),
  ];
  const results = searchStickers('皮卡丘 鼠', records);
  const ids = idsOf(results);
  assert.deepEqual(ids, ['t1', 't3', 't2', 's2', 's1', 'lo', 'o1', 'd1'], '四键字典序：档 → 覆盖 → 字段 → id');

  for (let i = 1; i < results.length; i += 1) {
    assert.ok(results[i - 1].textScore >= results[i].textScore, `整列 textScore 非增（${ids[i - 1]} → ${ids[i]}）`);
    if (results[i - 1].textScore === results[i].textScore) {
      assert.ok(results[i - 1].coverage >= results[i].coverage, `同档 coverage 非增（${ids[i - 1]} → ${ids[i]}）`);
      if (results[i - 1].coverage === results[i].coverage) {
        assert.ok(results[i - 1].breadth >= results[i].breadth, `同档同覆盖 breadth 非增（${ids[i - 1]} → ${ids[i]}）`);
      }
    }
  }
  assert.ok(ids.indexOf('t2') < ids.indexOf('lo'), '低档（0.80）次级信号全胜也越不过高档（1.00）');
  assert.equal(results.find((r) => r.sticker.id === 'lo').coverage, 1, 'lo 覆盖度满');
  assert.equal(results.find((r) => r.sticker.id === 'lo').breadth, 2, 'lo 命中 ocr+description 两字段');
});

test('同分终键：档/覆盖/字段全平 → id 字典序升序，dateAdded 翻转序列不变（REQ 2.4 · AC-3 unit）', () => {
  const base = { tags: ['老鼠'] };
  const a = makeSticker({ id: 'm:1', ...base, dateAdded: 1000 });
  const b = makeSticker({ id: 'm:2', ...base, dateAdded: 2000 });
  const first = searchStickers('鼠', [b, a]);
  assert.deepEqual(idsOf(first), ['m:1', 'm:2'], 'dateAdded=1000/2000 组：id 升序');

  const flipped = searchStickers('鼠', [
    makeSticker({ id: 'm:1', ...base, dateAdded: 2000 }),
    makeSticker({ id: 'm:2', ...base, dateAdded: 1000 }),
  ]);
  assert.deepEqual(idsOf(flipped), ['m:1', 'm:2'], 'dateAdded 翻转后序列不变——比较器零 dateAdded');

  const three = searchStickers('鼠', [
    makeSticker({ id: 'm:3', ...base, dateAdded: 3000 }),
    makeSticker({ id: 'm:1', ...base, dateAdded: 1000 }),
    makeSticker({ id: 'm:2', ...base, dateAdded: 2000 }),
  ]);
  assert.deepEqual(idsOf(three), ['m:1', 'm:2', 'm:3'], '四键全平按 id 字典序升序');
});

test('次级信号·多字段加成：同档同覆盖按 breadth 降序（dateAdded 反向铺垫不改序）', () => {
  const records = [
    makeSticker({ id: 'm:1', tags: ['怼人'], dateAdded: 300 }),
    makeSticker({ id: 'm:2', tags: ['怼人'], description: '日常怼人现场', dateAdded: 200 }),
    makeSticker({ id: 'm:3', tags: ['怼人'], ocr: '怼人', description: '怼人', dateAdded: 100 }),
  ];
  assert.deepEqual(matchSignals(['怼人'], records[0]), { textScore: 1, coverage: 1, breadth: 1 });
  assert.deepEqual(matchSignals(['怼人'], records[1]), { textScore: 1, coverage: 1, breadth: 2 });
  assert.deepEqual(matchSignals(['怼人'], records[2]), { textScore: 1, coverage: 1, breadth: 3 });

  const results = searchStickers('怼人', records);
  assert.deepEqual(idsOf(results), ['m:3', 'm:2', 'm:1'], '三字段 > 两字段 > 单字段；dateAdded 逆序铺垫不生效');
});

test('次级信号·覆盖度加成：同档按 coverage 降序，覆盖先于字段数（2/2 词单字段胜 1/2 词三字段）', () => {
  const partialThree = makeSticker({ id: 'm:1', tags: ['皮卡丘'], ocr: '皮卡丘', description: '皮卡丘', dateAdded: 900 });
  const fullOne = makeSticker({ id: 'm:2', tags: ['皮卡丘', '怼人'], dateAdded: 100 });
  assert.deepEqual(matchSignals(['皮卡丘', '怼人'], partialThree), { textScore: 1, coverage: 0.5, breadth: 3 });
  assert.deepEqual(matchSignals(['皮卡丘', '怼人'], fullOne), { textScore: 1, coverage: 1, breadth: 1 });

  const results = searchStickers('皮卡丘 怼人', [partialThree, fullOne]);
  assert.deepEqual(idsOf(results), ['m:2', 'm:1'], 'coverage 先于 breadth（D3）');
});

// ── AC-2 文本匹配与查询归一 ────────────────────────────────────────────

test('单字「鼠」三路命中：tag 老鼠 / description 含鼠 / ocr 含鼠 → 0.85 / 0.75 / 0.80 档', () => {
  const tagHit = makeSticker({ id: 'm:1', tags: ['老鼠'] });
  const descHit = makeSticker({ id: 'm:2', description: '卡通老鼠真可爱' });
  const ocrHit = makeSticker({ id: 'm:3', ocr: '米老鼠' });
  assert.equal(textScore(['鼠'], tagHit), 0.85);
  assert.equal(textScore(['鼠'], descHit), 0.75);
  assert.equal(textScore(['鼠'], ocrHit), 0.80);
  const results = searchStickers('鼠', [tagHit, descHit, ocrHit]);
  assert.equal(results.length, 3, '三路均命中（desc 档兜底在列）');
});

test('2-4 字短词：「皮卡丘」tag 全等 → 1.00', () => {
  assert.equal(textScore(['皮卡丘'], makeSticker({ tags: ['皮卡丘', '电气鼠'] })), 1.00);
});

test('OCR 全句查询：「你在说什么」ocr 子串 → 0.80（REQ 2.1 第二类词）', () => {
  assert.equal(textScore(['你在说什么'], makeSticker({ ocr: '啊？你在说什么' })), 0.80);
});

test('查询归一：trim · 空白折叠 · ASCII 小写 · 空串返回空且不抛错', () => {
  assert.deepEqual(normalizeQuery('  皮卡丘   ABC\tdef '), { raw: '皮卡丘 ABC def', tokens: ['皮卡丘', 'abc', 'def'] });
  assert.deepEqual(normalizeQuery(''), { raw: '', tokens: [] });
  assert.deepEqual(normalizeQuery('   '), { raw: '', tokens: [] });
  assert.deepEqual(normalizeQuery(null), { raw: '', tokens: [] });
  assert.deepEqual(normalizeQuery(undefined), { raw: '', tokens: [] });
  assert.equal(searchStickers('', [makeSticker({ tags: ['老鼠'] })]).length, 0, '空串不检索');
});

// ── AC-2/AC-5 编排与规模面 ────────────────────────────────────────────

test('runSearch：空查询返回 []；非空查询零网络 + 结果透传 searchStickers', async () => {
  const records = [
    makeSticker({ id: 'm:1', tags: ['老鼠'] }),
    makeSticker({ id: 'm:2', description: '一只老鼠' }),
    makeSticker({ id: 'm:3', tags: ['飞机'] }),
  ];
  assert.deepEqual(await runSearch('', storeOf(records)), [], '空串返回空');
  assert.deepEqual(await runSearch('   ', storeOf(records)), [], '纯空白返回空');

  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error('runSearch 恒零网络'); };
  try {
    const results = await runSearch('鼠', storeOf(records));
    assert.deepEqual(idsOf(results), idsOf(searchStickers('鼠', records)), '编排结果 = searchStickers 透传');
    assert.equal(calls, 0, '编排零 fetch（恒零网络，2 节契约）');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('500 条合成集排序 smoke：纯文本墙钟宽界 < 1000ms（打印实测值）', () => {
  const records = [];
  for (let i = 0; i < 500; i += 1) {
    records.push(makeSticker({
      id: `m:${i}`,
      tags: [`标签${i % 50}`, '共通词'],
      description: `第 ${i} 条描述，老鼠与猫的故事`,
      ocr: `图上文字 ${i}`,
      dateAdded: 1_727_000_000_000 + i,
    }));
  }
  const t0 = performance.now();
  const results = searchStickers('老鼠', records);
  const elapsed = performance.now() - t0;
  console.log(`searchStickers 500 条纯文本实测：${elapsed.toFixed(1)}ms（宽界 1000ms）`);
  assert.equal(results.length, 500, '500 条全部文本命中');
  assert.ok(elapsed < 1000, `墙钟宽界：${elapsed.toFixed(1)}ms < 1000ms`);
});
