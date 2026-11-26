// These families extend keyword recall. They describe topics, not agreement.
const families = [
  ['低成本', '小成本', '小投入', '小的投入', '小的invest', '小额投入', '输小', '损失有限', 'low cost', 'limited downside'],
  ['胜率', '成功率', '正确率', '成功概率', '经常失败', '经常失手', '每次都正确', '大多数时候正确', 'win rate', 'success rate'],
  ['输小赢大', '收益不对称', '风险收益不对称', '盈亏不对称', '上行空间大', 'asymmetric payoff', 'asymmetric returns'],
  ['投资', 'invest', 'investing', 'investment'],
  ['复盘', '事后回顾', '事后分析', 'retrospective', 'postmortem'],
  ['决策', 'decision', 'decisions'],
  ['扑克', '德州扑克', '牌局', 'poker'],
  ['机会成本', 'opportunity cost'],
  ['反馈', 'feedback'],
  ['数据库', 'database', 'databases'],
];

const stop = new Set(('以前 之前 记得 有没有 没有 什么 怎么 为什么 如何 那个 这个 这些 那些 我的 我们 自己 时候 当时 关于 相关 一个 一些 一下 里面 想过 说过 找找 找到 帮我 即使 是否 经常 可以 也许 值得 ' +
  'a an and any are as at be by can did do does for from had has have how i in is it me my of on or should that the there this to was what when where which with').split(/\s+/));
const segmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh', { granularity: 'word' })
  : null;

function normalize(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function terms(text) {
  const parts = segmenter
    ? Array.from(segmenter.segment(text), part => part.isWordLike ? part.segment : '')
    : text.match(/[\p{Script=Han}]+|[\p{L}\d]+/gu) ?? [];
  const words = new Set();
  for (const part of parts) {
    if (!part || stop.has(part)) continue;
    if (/^\p{Script=Han}+$/u.test(part)) {
      if (part.length < 2) continue;
      if (!segmenter) {
        for (let i = 1; i < part.length; i++) words.add(part.slice(i-1, i+1));
      } else {
        words.add(part);
      }
    } else if (part.length > 1 || /^\d$/.test(part)) {
      words.add(part);
    }
  }
  return words;
}

function containsPhrase(text, phrase) {
  if (!text.includes(phrase)) return false;
  if (!/^[a-z0-9]|[a-z0-9]$/.test(phrase)) return true;
  let offset = text.indexOf(phrase);
  while (offset !== -1) {
    const left = text[offset - 1] ?? '';
    const right = text[offset + phrase.length] ?? '';
    if ((!/^[a-z0-9]/.test(phrase) || !/[a-z0-9]/.test(left)) &&
        (!/[a-z0-9]$/.test(phrase) || !/[a-z0-9]/.test(right))) return true;
    offset = text.indexOf(phrase, offset + phrase.length);
  }
  return false;
}

function clueIn(body, aliases) {
  let match;
  for (const alias of aliases) {
    if ((!match || alias.length > match.length) && containsPhrase(body, alias)) match = alias;
  }
  return match;
}

function relatedBody(text) {
  return normalize(text.replace(/https?:\/\/[^\s<>“”‘’"，。！？，；、（）【】《》]+/giu, ' '));
}

export function relatedTopics(text) {
  const body = relatedBody(text);
  return families.flatMap(aliases => {
    const newClue = clueIn(body, aliases);
    return newClue ? [{ aliases, newClue }] : [];
  });
}

export function findRelatedRecord(topics, candidates) {
  let best = null;
  let bestCount = 0;
  for (const candidate of candidates) {
    const oldBody = relatedBody(candidate.text);
    const shared = topics.flatMap(({ aliases, newClue }) => {
      const oldClue = clueIn(oldBody, aliases);
      return oldClue ? [{ topic: aliases[0], newClue, oldClue }] : [];
    });
    if (shared.length > bestCount) {
      // A specific shared alias takes precedence over shorter clues such as “输小”.
      const clue = shared.reduce((a, b) =>
        a.newClue.length + a.oldClue.length >= b.newClue.length + b.oldClue.length ? a : b);
      best = { oldId: candidate.id, ...clue };
      bestCount = shared.length;
      if (bestCount === topics.length) break;
    }
  }
  return best;
}

// Returns original records so callers can link to the exact message.
export function rankMessages(messages, query) {
  const phrase = normalize(query).replace(/^[\s“”"‘’'？！?！。]+|[\s“”"‘’'？！?！。]+$/gu, '');
  if (!phrase || stop.has(phrase) || !/[\p{L}\d]/u.test(phrase)) return [];
  const words = terms(phrase);
  const concepts = families.filter(group => group.some(alias => containsPhrase(phrase, alias)));
  const results = [];
  for (const message of messages) {
    const body = normalize(message.text);
    const category = normalize(message.category);
    const exactBody = containsPhrase(body, phrase);
    const exactCategory = containsPhrase(category, phrase);
    const text = body + '\n' + category;
    const related = concepts.filter(group => group.some(alias => containsPhrase(text, alias))).length;
    let matched = 0;
    let score = 0;
    for (const word of words) {
      if (containsPhrase(body, word)) {
        matched++;
        score += 2 + Math.min(3, word.length / 2);
      } else if (containsPhrase(category, word)) {
        matched++;
        score += 1.5;
      }
    }
    const minimum = Math.max(1, Math.ceil((words.size + concepts.length) / 3));
    if (!exactBody && !exactCategory && matched + related < minimum) continue;
    score += Number(exactBody) * 35 + Number(exactCategory) * 19 + related * 4;
    results.push({ message, score });
  }
  return results.sort((a,b) => b.score - a.score ||
      String(b.message.createdAt).localeCompare(String(a.message.createdAt)))
    .map(result => result.message);
}
