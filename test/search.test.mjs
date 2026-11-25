import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rankMessages } from '../search.mjs';

const messages = [
  ['poker', '小的invest不需要每次都正确，甚至不需要大多数时候正确：寻找输小赢大的牌局', 'poker & life'],
  ['weather', '经常下雨，周末带伞。', '日常'],
  ['retry', '文件上传失败。', '软件'],
  ['risk', '我不认同把投资风险完全归结为波动。', '金融'],
  ['other', '我认同通过波动来衡量投资风险。', '金融'],
  ['db', '这个数据库连接偶尔会断开。', '软件'],
  ['tag', '留意行动前的信息。', 'Grade E'],
  ['falseSubstring', 'I said hello.', '日常'],
].map(([id, text, category], index) => ({
  id, text, category, createdAt: '2026-11-' + (10 + index)
}));

const ids = query => rankMessages(messages, query).map(item => item.id);

test('search finds a Chinese paraphrase, a case-insensitive category and an English alias', () => {
  assert.deepEqual(ids('有没有什么事，即使经常失败，也值得小成本试一下？'), ['poker']);
  assert.deepEqual(ids('GRADE E'), ['tag']);
  assert.deepEqual(ids('database'), ['db']);
});

test('search ranks matching stance and words first and returns the original message', () => {
  assert.equal(ids('我不认同把投资风险完全归结为波动')[0], 'risk');
  assert.equal(ids('上传失败')[0], 'retry');
  assert.equal(rankMessages(messages, '输小赢大')[0], messages[0]);
});

test('search omits incidental substrings and returns no matches for empty or unrelated queries', () => {
  for (const query of ['ai', '芝士蛋糕', '以前', '   ', '？；！']) {
    assert.deepEqual(ids(query), [], query);
  }
});
