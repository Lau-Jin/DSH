/**
 * 统一上下文整合 —— 把「相关历史会话 + 长期记忆 + 该加载的技能 + 未完成事项 + 涉及路径」
 * 一次整合成可直接使用的上下文包。
 *
 * 为什么需要它：插件有 18 个工具，agent 不可能每个都记得调 —— 于是出现用户说的
 * **「什么都不关联」**：新会话既不知道历史上做过什么，也不清楚该遵守哪些要求
 * （那些规范写在技能文件里）。这里给**单一入口**：传当前任务（`query`）或当前会话
 * （`sessionId`），返回一份整合好的 Markdown 上下文 + 结构化数据，并给出「为什么相关」。
 *
 * 数据来源（全部只读）：
 *   - 会话卡：`lib/cards.mjs` 的 matchQuery（同义扩展 + BM25，与 search 同源）
 *   - 长期记忆：`lib/notes.mjs` 的 queryNotes（相关度 + 重要度 + 新鲜度）
 *   - 技能：`lib/skills.mjs` 的 searchSkills / listSkills（多技能根已合并）
 *   - 未完成事项：会话卡里预抽的 `openItems`
 */
import { matchQuery } from './cards.mjs';
import { queryNotes } from './notes.mjs';
import { searchSkills, listSkills } from './skills.mjs';
import { projectOf, matches as matchesWorkspace } from './workspace.mjs';

const appOf = (x) => String(x?.app || 'dsh');
const clampInt = (n, min, max, dflt) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.trunc(v))) : dflt;
};

/** 查询词（小写）。空 query 返回空数组 —— 调用方据此决定「按主题」还是「按最近」。 */
function termsOf(query) {
  return String(query || '').toLowerCase().split(/\s+/).filter((s) => s.length >= 2);
}

/** 文本是否与查询词沾边（任一命中即算）。 */
function hitsTerms(text, terms) {
  if (!terms.length) return false;
  const lower = String(text || '').toLowerCase();
  return terms.some((t) => lower.includes(t));
}

/**
 * 构建统一上下文（**同步**：只读本地文件与内存索引，没有任何网络调用）。
 *
 * @param {object} options
 * @param {string} [options.indexDir] 索引目录（调用方传，避免本模块猜路径）
 * @param {object} options.cardsDoc  会话卡文档 `{cards: {...}}`
 * @param {object} options.notesDoc  记忆文档
 * @param {string} [options.query]   当前任务描述
 * @param {string} [options.sessionId] 当前会话 id（支持前缀）
 * @param {string} [options.app]     dsh / workbuddy / all
 * @param {string} [options.workspace] 工作区过滤（项目名或路径）
 * @param {number} [options.limit]   最多整合几个会话
 * @param {number} [options.maxChars] Markdown 上限
 * @param {boolean} [options.includeSkills=true]
 * @param {boolean} [options.includeMemories=true]
 * @param {boolean} [options.includeOpen=true]
 * @param {(cardsDoc: object, query: string, opts: object) => Array} options.matchQueryFn
 * @param {(doc: object, opts: object) => Array} options.queryNotesFn
 * @param {(opts: object) => object} options.searchSkillsFn
 * @param {() => object} options.listSkillsFn
 */
export function buildContext(options = {}) {
  const {
    cardsDoc = { cards: {} },
    notesDoc = { notes: [] },
    query = '',
    sessionId = '',
    app = 'all',
    workspace = '',
    maxChars = 6000,
    includeSkills = true,
    includeMemories = true,
    includeOpen = true,
    matchQueryFn = matchQuery,
    queryNotesFn = queryNotes,
    searchSkillsFn = searchSkills,
    listSkillsFn = listSkills,
  } = options;
  const limit = clampInt(options.limit, 1, 20, 6);
  const terms = termsOf(query);
  const cards = Object.values(cardsDoc.cards || {});

  /* ---------------------------------------------------------- 1. 相关历史会话 */
  const scoped = cards.filter((c) => {
    if (app && app !== 'all' && appOf(c).toLowerCase() !== String(app).toLowerCase()) return false;
    if (workspace && !matchesWorkspace(c.workspace, workspace)) return false;
    return true;
  });

  let picked = [];
  let mode = 'recent';
  if (sessionId) {
    // 指定了当前会话：以它为种子（前缀匹配），再补几个同主题的
    const key = String(sessionId).trim().toLowerCase();
    const seed = scoped.find((c) => String(c.id).toLowerCase() === key)
      || scoped.find((c) => String(c.id).toLowerCase().startsWith(key));
    if (seed) {
      mode = 'session';
      const others = query
        ? matchQueryFn({ cards: Object.fromEntries(scoped.map((c) => [c.id, c])) }, query, { limit: limit - 1, workspace })
          .map((r) => ({ card: r.card, score: r.score, reasons: reasonFrom(r) }))
        : scoped.filter((c) => c.id !== seed.id)
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          .slice(0, limit - 1)
          .map((card) => ({ card, score: 0, reasons: ['时间上接近'] }));
      picked = [{ card: seed, score: 999, reasons: ['当前会话'] }, ...others];
    }
  }
  if (picked.length === 0 && query) {
    mode = 'topic';
    picked = matchQueryFn({ cards: Object.fromEntries(scoped.map((c) => [c.id, c])) }, query, { limit, workspace })
      .map((r) => ({ card: r.card, score: r.score, reasons: reasonFrom(r) }));
  }
  if (picked.length === 0) {
    picked = scoped
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, limit)
      .map((card) => ({ card, score: 0, reasons: ['最近的会话'] }));
  }

  const sessions = picked.map(({ card, score, reasons }) => ({
    id: card.id,
    app: appOf(card),
    title: String(card.title || '').slice(0, 120),
    project: projectOf(card.workspace) || '(未记录)',
    updatedAt: card.updatedAt || 0,
    score: +Number(score || 0).toFixed(2),
    reasons,
    decisions: (card.decisions || []).slice(0, 3).map((d) => String(d).slice(0, 200)),
    questions: (card.questions || []).slice(0, 2).map((q) => String(q).slice(0, 160)),
    paths: (card.paths || []).slice(0, 5),
    keywords: (card.keywords || []).slice(0, 8),
    openItems: (card.openItems || []).slice(0, 3).map((i) => ({ text: i.text, seq: i.seq, kind: i.kind })),
  }));

  /* ---------------------------------------------------------- 2. 长期记忆 */
  let memories = [];
  if (includeMemories) {
    const seedText = query || sessions.map((s) => s.title).join(' ');
    memories = queryNotesFn(notesDoc, { query: seedText, limit: clampInt(options.memoryLimit, 1, 20, 5) })
      .map((r) => ({
        id: r.note.id,
        type: r.note.type,
        text: String(r.note.text).slice(0, 240),
        tags: r.note.tags || [],
        score: +Number(r.score || 0).toFixed(2),
      }));
  }

  /* ---------------------------------------------------------- 3. 该加载的技能 */
  let skills = [];
  if (includeSkills) {
    if (terms.length) {
      // 有主题：只给**命中**的技能（连同命中的文件），agent 据此决定要不要读
      const hit = searchSkillsFn({ query, limit: 5 });
      const bySkill = new Map();
      for (const h of (hit.hits || [])) {
        const slot = bySkill.get(h.skill) || { name: h.skill, description: h.description, path: h.path, why: [] };
        if (slot.why.length < 3 && !slot.why.includes(`${h.file}:${h.line}`)) slot.why.push(`${h.file}:${h.line}`);
        bySkill.set(h.skill, slot);
      }
      skills = [...bySkill.values()];
    } else {
      // 没有主题：给一份「本机已装技能」清单，让 agent 知道有哪些规范可用
      skills = (listSkillsFn().skills || []).slice(0, 8).map((s) => ({
        name: s.name, description: String(s.description || '').slice(0, 200), path: s.primaryPath, why: [],
      }));
    }
  }

  /* ---------------------------------------------------------- 4. 未完成事项 */
  let openItems = [];
  if (includeOpen) {
    const seen = new Set();
    const push = (card, item) => {
      const key = `${card.id}:${item.seq}`;
      if (seen.has(key)) return false;
      seen.add(key);
      openItems.push({
        text: String(item.text).slice(0, 200),
        kind: item.kind, seq: item.seq,
        sessionId: card.id, title: String(card.title || '').slice(0, 80),
        project: projectOf(card.workspace) || '(未记录)',
        hit: terms.length ? hitsTerms(item.text, terms) : false,
      });
      return true;
    };
    // ① 相关会话里的未完成事项**全收**（它们已经是被选中的相关会话，不该再被词过滤掉）
    for (const { card } of picked) {
      for (const item of (card.openItems || [])) push(card, item);
    }
    // ② 全库再捞一遍「命中关键词」的（跨会话，避免只看选中的几个漏掉）
    if (terms.length) {
      for (const card of scoped) {
        if (picked.some((p) => p.card.id === card.id)) continue;
        for (const item of (card.openItems || [])) {
          if (hitsTerms(item.text, terms)) push(card, item);
          if (openItems.length >= 24) break;
        }
        if (openItems.length >= 24) break;
      }
    }
    // ③ 还是空（没主题也没选中会话有未完成）→ 给最近的
    if (openItems.length === 0) {
      for (const card of scoped.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 8)) {
        for (const item of (card.openItems || []).slice(0, 2)) push(card, item);
        if (openItems.length >= 12) break;
      }
    }
    // 命中关键词的排前面，其余按会话时间
    openItems.sort((a, b) => Number(b.hit) - Number(a.hit));
    openItems = openItems.slice(0, 12).map(({ hit, ...rest }) => rest);
  }

  /* ---------------------------------------------------------- 5. 涉及路径（去重汇总） */
  const pathSet = new Map();
  for (const s of sessions) {
    for (const p of s.paths) {
      const key = String(p).toLowerCase();
      if (!pathSet.has(key)) pathSet.set(p, 0);
      pathSet.set(p, pathSet.get(key) + 1);
    }
  }
  const paths = [...pathSet.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([p]) => p);

  /* ---------------------------------------------------------- 6. 组装 Markdown
   *
   * 预算分配：历史会话那段最占地方，如果让它自由生长，`maxChars` 一紧就会把
   * **技能（规范）/ 未完成 / 路径**这些后段整段截掉 —— 而「要求必须都用到」正是
   * 本工具存在的理由。所以给后段预留额度（reserve），会话段只在剩余额度内展开。
   */
  const lines = [];
  const heading = query ? `主题「${query}」` : (sessionId ? `会话 ${sessionId}` : '最近上下文');
  lines.push(`# 上下文 · ${heading}`, '');
  lines.push(`> 来源：${sessions.length} 个历史会话 · ${memories.length} 条记忆 · ${skills.length} 个技能 · ${openItems.length} 条未完成事项`, '');
  const headChars = lines.join('\n').length;

  // 技能（规范）排在记忆**前面**：预算吃紧时先保「必须遵守什么」，
  // 这正是「要求都要用到」的落点。
  let memForTail = memories;
  const buildTail = (openList, pathList) => {
    const out = [];
    if (skills.length) {
      out.push(`## 相关技能（${skills.length}）—— 需要遵守的规范在这里`, '');
      for (const s of skills) {
        out.push(`- \`${s.name}\`：${(s.description || '').slice(0, 160)}`);
        if (s.why && s.why.length) out.push(`  - 命中：${s.why.join('、')}`);
      }
      out.push('');
    }
    if (memForTail.length) {
      out.push(`## 已确认的长期记忆（${memForTail.length}）`, '');
      for (const m of memForTail) out.push(`- [${m.type}] ${m.text}`);
      out.push('');
    }
    if (openList.length) {
      out.push(`## 未完成 / 待跟进（${openList.length}）`, '');
      for (const i of openList) out.push(`- [${i.kind === 'todo' ? '待办' : '跟进'}] ${i.text} —— ${i.title}（\`${i.sessionId}\` seq ${i.seq}）`);
      out.push('');
    }
    if (pathList.length) {
      out.push(`## 涉及路径（${pathList.length}）`, '');
      for (const p of pathList) out.push(`- \`${p}\``);
      out.push('');
    }
    out.push('---', '');
    out.push('需要原文：`session_index_get {sessionId, seqs:[…]}`；搜细节：`session_index_search`；'
      + '看关联：`session_index_related`；接着上次干：`session_index_resume`。');
    return out.join('\n');
  };

  // 后段自身也可能超预算：砍的顺序是 路径 → 未完成 → 记忆（技能最后保留）
  let openForTail = openItems;
  let pathsForTail = paths;
  let tailText = buildTail(openForTail, pathsForTail);
  const tailRoom = () => Math.max(400, maxChars - headChars - 500);
  while (tailText.length > tailRoom() && pathsForTail.length > 3) {
    pathsForTail = pathsForTail.slice(0, Math.max(3, pathsForTail.length - 4));
    tailText = buildTail(openForTail, pathsForTail);
  }
  while (tailText.length > tailRoom() && openForTail.length > 3) {
    openForTail = openForTail.slice(0, Math.max(3, openForTail.length - 4));
    tailText = buildTail(openForTail, pathsForTail);
  }
  while (tailText.length > tailRoom() && memForTail.length > 2) {
    memForTail = memForTail.slice(0, Math.max(2, memForTail.length - 2));
    tailText = buildTail(openForTail, pathsForTail);
  }
  // 仍然超：把记忆条文截短（技能正文不动）
  if (tailText.length > tailRoom()) {
    memForTail = memForTail.map((m) => ({ ...m, text: String(m.text).slice(0, 90) }));
    tailText = buildTail(openForTail, pathsForTail);
  }

  // 后段（记忆/技能/未完成/路径/出口）**先占额度**：会话段只用剩下的空间展开。
  // 这样 maxChars 再紧，也不会把「要求（技能）」和「还没做完的」挤掉。
  const reserve = Math.min(tailText.length + 120, Math.max(0, maxChars - headChars - 300));
  const sessionBudget = Math.max(300, maxChars - headChars - reserve);
  const sessionLines = [];
  if (sessions.length) {
    sessionLines.push(`## 相关历史会话（${sessions.length}）`, '');
    let used = 0;
    let shown = 0;
    for (const s of sessions) {
      const block = [];
      block.push(`### ${s.title || s.id}`);
      block.push(`- 会话 \`${s.id}\` · ${s.app} · 项目 ${s.project} · ${s.updatedAt ? new Date(s.updatedAt).toISOString().slice(0, 10) : '时间未知'}`);
      if (s.reasons && s.reasons.length) block.push(`- 为什么相关：${s.reasons.join('；')}`);
      for (const d of s.decisions) block.push(`- 结论：${d}`);
      for (const q of s.questions) block.push(`- 当时的目标：${q}`);
      if (s.openItems.length) {
        block.push('- 未完成：');
        for (const i of s.openItems) block.push(`  - [${i.kind === 'todo' ? '待办' : '跟进'}] ${i.text}（seq ${i.seq}）`);
      }
      block.push('');
      const text = block.join('\n');
      if (used + text.length > sessionBudget) {
        // 预算不够整块：先给个**紧凑行**（标题 + id），仍放不下就留说明退出 ——
        // 绝不超预算，否则后面的「技能 / 未完成 / 路径」会被整体截掉。
        const compact = `- ${s.title || s.id}（\`${s.id}\`）`;
        if (shown === 0 && used + compact.length <= sessionBudget) {
          sessionLines.push(compact, '');
          used += compact.length + 1;
          shown += 1;
          continue;
        }
        sessionLines.push(`（会话段预算不足，仅展开 ${shown}/${sessions.length} 个；调大 limit 或 maxChars 可看全）`, '');
        break;
      }
      sessionLines.push(text);
      used += text.length;
      shown += 1;
    }
    if (shown < sessions.length) sessionLines.push(`（还有 ${sessions.length - shown} 个相关会话未展开，用 limit 放大或 session_index_list 查看）`, '');
  }

  const markdown = [...lines, ...sessionLines, tailText].join('\n');
  const truncated = markdown.length > maxChars;
  return {
    ok: true,
    mode,
    query: query || undefined,
    sessionId: sessionId || undefined,
    app,
    workspace: workspace || undefined,
    sessions,
    memories,
    skills,
    openItems,
    paths,
    sources: {
      sessions: sessions.length, memories: memories.length,
      skills: skills.length, openItems: openItems.length, paths: paths.length,
    },
    context: truncated ? `${markdown.slice(0, Math.max(0, maxChars - 40))}\n…（已按 maxChars 截断）` : markdown,
    chars: markdown.length,
    truncated,
    sections: {
      head: headChars, sessions: sessionLines.join('\n').length, tail: tailText.length,
    },
    hint: '把 context 直接当上下文用；结构化字段（sessions/memories/skills/openItems）便于按需取详情'
      + '；技能/未完成/路径这几段**不会**被会话段挤掉（有预留额度）',
  };
}

/** 把 matchQuery 的命中转成「为什么相关」。 */
function reasonFrom(row) {
  const reasons = [];
  if (row.hitPaths && row.hitPaths.length) reasons.push(`共享路径 ${row.hitPaths.slice(0, 2).join(' / ')}`);
  if (row.hitKeywords && row.hitKeywords.length) reasons.push(`共同关键词 ${row.hitKeywords.slice(0, 4).join('、')}`);
  if (!reasons.length) reasons.push('主题相近');
  return reasons;
}
