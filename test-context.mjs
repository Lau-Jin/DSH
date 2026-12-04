/**
 * 统一上下文单测（v3.3）：session_index_context 的核心 buildContext。
 *
 * 全程用造出来的卡片/记忆/技能，不碰真实索引。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const { buildContext } = await import(pathToFileURL(path.join(ROOT, 'lib', 'context.mjs')).href);

let checks = 0;
let failed = 0;
function check(name, ok, extra) {
  checks += 1;
  if (ok) console.log('  PASS ' + name + (extra ? ' | ' + extra : ''));
  else { failed += 1; console.log('  FAIL ' + name + (extra ? ' | ' + extra : '')); }
}

const now = Date.now();
const cardsDoc = {
  cards: {
    a: {
      id: 'session-aaaa', app: 'dsh', workspace: 'D:\\p\\DSH', title: '面板失效排查',
      updatedAt: now - 1000,
      decisions: ['结论：execFileSync 阻塞了事件循环'],
      questions: ['为什么面板一片空白'],
      paths: ['D:\\p\\DSH\\lib\\client.js'], keywords: ['面板', '阻塞'],
      openItems: [{ text: '下一步要补一条回归测试', seq: 12, kind: 'todo', time: now }],
    },
    b: {
      id: 'session-bbbb', app: 'workbuddy', workspace: 'd-WorkBuddy-p-DSH', title: '安全审计处置',
      updatedAt: now - 5000,
      decisions: ['结论：白名单要先圈选授权'], questions: ['怎么处置告警'],
      paths: ['D:\\p\\DSH\\server.mjs'], keywords: ['安全', '审计', '面板'],
      openItems: [{ text: '还没确认扫描结果口径', seq: 3, kind: 'followUp', time: now - 100 }],
    },
    c: {
      id: 'session-cccc', app: 'dsh', workspace: 'D:\\p\\Other', title: '无关会话',
      updatedAt: now - 9000, decisions: [], questions: [], paths: [], keywords: ['周报'], openItems: [],
    },
  },
};
const notesDoc = {
  notes: [
    { id: 'n1', type: 'decision', text: '面板优先走 HTTP 通道', tags: ['面板'], importance: 5, updatedAt: now },
    { id: 'n2', type: 'fact', text: '索引目录在 ~/.dsh/session-index', tags: [], importance: 3, updatedAt: now },
  ],
};

// 技能桩：按主题命中
const fakeSkills = {
  searchSkillsFn: ({ query }) => (query.includes('面板')
    ? { hits: [{ skill: 'ops-platform-sop', description: '运维规范', path: 'C:/s', file: 'SKILL.md', line: 4 }] }
    : { hits: [] }),
  listSkillsFn: () => ({ skills: [{ name: 'ops-platform-sop', description: '运维规范', primaryPath: 'C:/s' }] }),
};

/* ------------------------------------------------------------ 按主题 */
const byQuery = buildContext({
  cardsDoc, notesDoc, query: '面板 失效', limit: 3, maxChars: 8000, ...fakeSkills,
});
check('按主题选中相关会话', byQuery.mode === 'topic' && byQuery.sessions.length >= 2, `${byQuery.sessions.length} 个`);
check('命中会话带「为什么相关」',
  byQuery.sessions[0].reasons.length > 0 && byQuery.sessions[0].reasons[0] !== '主题相近',
  byQuery.sessions[0].reasons.join('/'));
check('记忆被整合进来', byQuery.memories.length === 2, `${byQuery.memories.length} 条`);
check('技能被整合进来（含命中位置）',
  byQuery.skills.length === 1 && byQuery.skills[0].why.includes('SKILL.md:4'),
  JSON.stringify(byQuery.skills));
check('未完成事项被整合进来', byQuery.openItems.length >= 1, `${byQuery.openItems.length} 条`);
check('涉及路径被汇总', byQuery.paths.some((p) => /client\.js|server\.js/.test(p)), `${byQuery.paths.length} 条`);
check('Markdown 含各段标题',
  /## 相关历史会话/.test(byQuery.context) && /## 已确认的长期记忆/.test(byQuery.context)
  && /## 相关技能/.test(byQuery.context) && /## 未完成/.test(byQuery.context),
  `${byQuery.chars} 字`);
check('来源计数与实际一致',
  byQuery.sources.sessions === byQuery.sessions.length && byQuery.sources.skills === byQuery.skills.length,
  JSON.stringify(byQuery.sources));

/* ------------------------------------------------------------ 按会话 id（前缀） */
const bySession = buildContext({
  cardsDoc, notesDoc, sessionId: 'session-aa', limit: 3, maxChars: 8000, ...fakeSkills,
});
check('按会话 id（前缀）定位', bySession.mode === 'session' && bySession.sessions[0].id === 'session-aaaa',
  bySession.sessions[0]?.id);
check('种子会话标为「当前会话」', bySession.sessions[0].reasons.includes('当前会话'),
  bySession.sessions[0].reasons.join('/'));

/* ------------------------------------------------------------ 无主题（全景） */
const overview = buildContext({ cardsDoc, notesDoc, limit: 2, maxChars: 8000, ...fakeSkills });
check('无主题时给最近全景', overview.mode === 'recent' && overview.sessions.length === 2, overview.mode);
check('无主题时技能给已装清单', overview.skills.length === 1 && !overview.skills[0].why.length,
  overview.skills.map((s) => s.name).join(','));
check('无主题时未完成事项不为空', overview.openItems.length >= 1, `${overview.openItems.length} 条`);

/* ------------------------------------------------------------ 开关与截断 */
const noSkills = buildContext({ cardsDoc, notesDoc, query: '面板', includeSkills: false, ...fakeSkills });
check('includeSkills:false 时不给技能', noSkills.skills.length === 0 && noSkills.sources.skills === 0);

const noMem = buildContext({ cardsDoc, notesDoc, query: '面板', includeMemories: false, ...fakeSkills });
check('includeMemories:false 时不给记忆', noMem.memories.length === 0);

const tiny = buildContext({ cardsDoc, notesDoc, query: '面板', maxChars: 400, ...fakeSkills });
check('超长时截断并标记 truncated', tiny.truncated === true && tiny.context.length <= 400,
  `${tiny.context.length} 字`);

/* ------------------------------------------------------------ 边界 */
const empty = buildContext({ cardsDoc: { cards: {} }, notesDoc: { notes: [] }, query: '随便', ...fakeSkills });
check('空索引不崩、给空结构',
  empty.ok === true && empty.sessions.length === 0 && empty.memories.length === 0 && empty.context.includes('# 上下文'));

const workspaceScoped = buildContext({
  cardsDoc, notesDoc, query: '面板', workspace: 'DSH', limit: 5, ...fakeSkills,
});
check('按项目过滤（同一项目两种写法都算）',
  workspaceScoped.sessions.every((s) => s.project === 'DSH') && workspaceScoped.sessions.length >= 2,
  workspaceScoped.sessions.map((s) => s.project).join(','));

/* ------------------------------------------------------------ 真实索引冒烟（只读） */
try {
  const idx = path.join(os.homedir(), '.dsh', 'session-index');
  if (fs.existsSync(path.join(idx, 'cards.json'))) {
    const { loadCards } = await import(pathToFileURL(path.join(ROOT, 'lib', 'index-store.mjs')).href);
    const { loadNotes } = await import(pathToFileURL(path.join(ROOT, 'lib', 'notes.mjs')).href);
    const t0 = Date.now();
    const real = buildContext({ cardsDoc: loadCards(idx), notesDoc: loadNotes(idx), query: '插件', limit: 4, maxChars: 3000 });
    check('真实索引能出上下文', real.ok === true && real.sessions.length > 0,
      `${real.sessions.length} 会话 / ${real.memories.length} 记忆 / ${real.skills.length} 技能 · ${Date.now() - t0}ms`);
  } else {
    check('真实索引能出上下文（跳过：本机没有索引）', true, 'skip');
  }
} catch (err) {
  check('真实索引能出上下文', false, err.message);
}

console.log(`\n==== ${checks - failed}/${checks} session-index context checks passed ====`);
process.exit(failed === 0 ? 0 : 1);
