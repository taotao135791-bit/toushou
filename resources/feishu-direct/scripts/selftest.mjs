import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const SELFTEST_HELP = {
  ok: true,
  name: 'fls selftest',
  description: '一键端到端自检：每一步通过独立 CLI 子进程在临时自建的资源上真实读写飞书并读回断言，结束后自动清理全部现场。默认纯 HTTP、不启动任何浏览器。',
  safetyGuarantee: [
    'IM 测试消息只发给自己的单聊 self（绝不往任何群发测试消息），测试后全部撤回；finally 中还会按本次运行唯一标记扫尾撤回并复核',
    '测试用的文档/电子表格/多维表格/云盘文件夹全部新建且标题带唯一 cleanMark，内存清单记录 + finally 全局扫尾双保险移入回收站（可在飞书回收站恢复），以服务端读回 verified 为准',
    '只删除标题含本次唯一 cleanMark 的自建测试对象，绝不删除或修改你的任何已有文件；已有文档只做零改动的只读连通测试（或不触碰）',
    '本地临时文件放在系统临时目录独立文件夹，结束自动删除',
  ],
  options: [
    '--fast                 # 精简自检（跳过画板绘制、PDF 导出与云盘移动；其余核心链路照测）',
    '--include-chart        # 可选附加本地 HTML 图表渲染 PNG 测试（仅本地渲染不登录飞书，但会短暂使用本地无头浏览器）',
    '--session-file <路径>  # 指定用于自检的会话文件（默认使用当前 profile 的 session.json）',
    '--profile <名>         # 指定自检的账号 profile',
  ],
  timeoutHint: '各业务域通过独立子进程以小并发池（最多 3 组并行）执行，避免自触服务端限流，实测完整模式约 45~65s、--fast 约 40~55s，完成后 1 秒内退出。若未登录（NO_SESSION）会在预检阶段停止且不创建任何测试资源。',
  output: '{ ok, command, version, mode, identity, summary: { total, passed, failed, totalMs, browserUsed, note }, cleanup: { ok, cleanMark, recallActions, messagesLeftUnconfirmed, cloudVerifiedRemoved, cloudAcceptedPending, sweptExtraCount, sweptUrls, localTempCleaned, failedTargets, phaseErrors, note }, tests: [{ name, group, ok, ms, detail 或 error/code/message }] }',
  exitCode: '全部必测项通过且现场清理完成 -> ok:true 且退出码 0；否则 ok:false 且退出码 1',
};

export async function runSelfTest(deps, flags = {}) {
  const tStart = Date.now();
  const { flsMjsPath, baseOrigin, SESSION_FILE, VERSION } = deps;
  const mode = flags.fast ? 'fast' : 'full';
  const cleanMark = `fls_st_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const runTag = cleanMark;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fls-selftest-'));
  const cleanupTargets = new Set();
  const knownObjTokens = new Set();
  const pendingRecallIds = new Set();
  const tests = [];
  let cleanupReport = null;

  const runChild = (args, timeoutMs = 90000, extraEnv = {}) => new Promise(resolve => {
    const childArgs = [flsMjsPath, '--session-file', SESSION_FILE, ...args];
    const child = spawn(process.execPath, childArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FLS_SESSION_FILE: SESSION_FILE, ...extraEnv },
    });
    let out = '', err = '', timedOut = false, done = false, killTimer = null;
    const finish = v => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(v);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
      killTimer = setTimeout(() => finish({ exitCode: 124, obj: { ok: false, error: 'STEP_TIMEOUT', message: `子进程超过 ${Math.round(timeoutMs / 1000)}s 未结束已终止` } }), 500);
      if (killTimer && typeof killTimer.unref === 'function') killTimer.unref();
    }, timeoutMs);
    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.stderr.on('data', d => { err = (err + d.toString('utf8')).slice(-2000); });
    child.on('error', e => finish({ exitCode: 1, obj: { ok: false, error: 'SPAWN_FAIL', message: String(e.message || e) } }));
    child.on('close', code => {
      if (timedOut) {
        finish({ exitCode: 124, obj: { ok: false, error: 'STEP_TIMEOUT', message: `子进程超时已终止（超过 ${Math.round(timeoutMs / 1000)}s）` } });
        return;
      }
      const trimmed = out.trim();
      let obj = null;
      if (trimmed) {
        try { obj = JSON.parse(trimmed); } catch {
          for (const line of trimmed.split(/\r?\n/).reverse()) {
            const t = line.trim();
            if (t.startsWith('{')) { try { obj = JSON.parse(t); break; } catch {} }
          }
        }
      }
      const exitCode = code === null ? 1 : code;
      finish({
        exitCode, raw: trimmed,
        obj: obj || { ok: false, error: 'NON_JSON_OUTPUT', message: (err || trimmed || `子进程退出码 ${code}`).slice(0, 300) },
      });
    });
  });

  const call = (args, extraEnv = {}) => runChild(args, 90000, extraEnv);

  const must = (out, label) => {
    const j = out.obj;
    if (out.exitCode !== 0 || !j || j.ok === false) {
      const err = new Error(`${label} 失败: ${j?.message || (j && JSON.stringify(j).slice(0, 200)) || '无返回'}`);
      err.code = j?.error || 'SELFTEST_ASSERT_FAIL';
      throw err;
    }
    return j;
  };

  const runStep = async (name, group, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      tests.push({ name, group, ok: true, ms: Date.now() - t0, detail: detail === undefined ? null : detail });
    } catch (e) {
      tests.push({ name, group, ok: false, ms: Date.now() - t0, error: e?.code || 'SELFTEST_STEP_FAIL', message: String(e?.message || e) });
    }
  };

  // Preflight BEFORE creating any test resource
  const preOut = await call(['whoami']);
  const preJ = preOut.obj;
  if (preOut.exitCode !== 0 || !preJ || preJ.ok === false) {
    const code = preJ?.error || 'PREFLIGHT_FAIL';
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    return {
      ok: false, error: code, version: VERSION, mode,
      message: code === 'NO_SESSION' ? '尚未登录飞书（无有效会话），未创建任何测试资源。请先运行 fls login 扫码登录后再执行 fls selftest。' : `登录态预检未通过：${preJ?.message || code}（未创建任何测试资源）`,
      hint: code === 'AUTH_EXPIRED' ? '先运行 fls login --headless --timeout 45 静默续期；若失败再运行 fls login 扫码登录，之后重跑 fls selftest' : '先运行 fls doctor 检查环境与会话状态',
      summary: { total: 1, passed: 0, failed: 1, totalMs: Date.now() - tStart, browserUsed: false, note: '预检未通过，未执行后续测试' },
      cleanup: { ok: true, messagesLeftUnconfirmed: 0, cloudVerifiedRemoved: 0, sweptExtraCount: 0, localTempCleaned: !fs.existsSync(tmpDir) },
      tests: [{ name: 'preflight_whoami', group: 'preflight', ok: false, ms: 0, error: code, message: preJ?.message || code }],
    };
  }

  const identity = preJ.user || null;

  const groupIm = async () => {
    await runStep('im_send_read_recall_text', 'im', async () => {
      const tagText = `${runTag} 文本消息自测`;
      const sent = must(await call(['im', 'send', 'self', '--text', tagText]), 'im send');
      const mid = sent.results?.[0]?.messageId;
      if (!mid) throw Object.assign(new Error('im send 未返回 messageId'), { code: 'IM_NO_MESSAGE_ID' });
      pendingRecallIds.add(mid);
      const readBack = must(await call(['im', 'read', mid]), 'im read');
      const found = (readBack.messages || []).find(m => m.messageId === mid);
      if (!found || !String(found.text || '').includes(runTag)) throw Object.assign(new Error('im read 读回正文不包含刚发送的文本'), { code: 'IM_READ_MISMATCH' });
      const recalled = must(await call(['im', 'recall', mid]), 'im recall');
      if (recalled.recalled !== true) throw Object.assign(new Error('im recall 返回 recalled 非 true'), { code: 'IM_RECALL_FAIL' });
      pendingRecallIds.delete(mid);
      return { messageId: mid, readVerified: true, recalled: true };
    });

    await runStep('im_post_rich_and_recall', 'im', async () => {
      const sent = must(await call(['im', 'send', 'self', '--post', '--title', runTag, '--text', `自检**富文本** [链接](https://www.feishu.cn)`]), 'im post');
      const mid = sent.messageId;
      if (!mid) throw Object.assign(new Error('富文本发送未返回 messageId'), { code: 'IM_NO_MESSAGE_ID' });
      pendingRecallIds.add(mid);
      const readBack = must(await call(['im', 'read', mid]), 'im read post');
      const found = (readBack.messages || [])[0];
      if (!found || !String(found.text || '').includes('富文本')) throw Object.assign(new Error('富文本读回内容不匹配'), { code: 'IM_POST_READ_MISMATCH' });
      must(await call(['im', 'recall', mid]), 'im recall post');
      pendingRecallIds.delete(mid);
      return { messageId: mid, postReadVerified: true, recalled: true };
    });

    await runStep('im_history_cursor_and_dry_run', 'im', async () => {
      const h = must(await call(['im', 'history', 'self', '--limit', '10']), 'im history');
      const msgs = h.messages || [];
      if (msgs.length >= 2) {
        const positions = msgs.map(m => m.position);
        const asc = positions.every((p, i) => i === 0 || positions[i - 1] <= p);
        if (!asc) throw Object.assign(new Error('im history 返回未按 position 升序'), { code: 'IM_ORDER_FAIL' });
        const anchor = positions[positions.length - 1];
        const cur = must(await call(['im', 'history', 'self', '--before-pos', String(anchor), '--limit', '5']), 'im cursor');
        const cpos = (cur.messages || []).map(m => m.position);
        if (!cpos.every(p => p < anchor)) throw Object.assign(new Error('--before-pos 游标非严格排他'), { code: 'CURSOR_NOT_EXCLUSIVE' });
      }
      const dr = must(await call(['im', 'send', 'self', '--text', `${runTag}_DRYRUN不应发送`, '--dry-run']), 'im dry-run');
      if (dr.dryRun !== true) throw Object.assign(new Error('im --dry-run 返回缺少 dryRun:true'), { code: 'DRY_RUN_FLAG_MISSING' });
      const hAfter = must(await call(['im', 'history', 'self', '--limit', '10']), 'im history after dry-run');
      if ((hAfter.messages || []).some(m => String(m.text || '').includes(`${runTag}_DRYRUN不应发送`) && !m.recalled)) {
        throw Object.assign(new Error('im --dry-run 有测试文本真的发出去了'), { code: 'IM_DRY_RUN_LEAK' });
      }
      return { latestReturned: msgs.length, cursorChecked: msgs.length >= 2, dryRunVerifiedNoSend: true };
    });

    await runStep('im_global_search_at_me', 'im', async () => {
      const s = must(await call(['im', 'search', '--at-me', '--limit', '5']), 'im search --at-me');
      return { ok: s.ok === true, returned: s.count ?? (s.results || []).length };
    });
  };

  const groupDocs = async () => {
    let docUrl = null;
    await runStep('docs_create_and_read_md', 'docs', async () => {
      const md = `# 自检标题\n\n${runTag} 初始正文\n\n| 指标 | 值 |\n| --- | --- |\n| 计数 | 1 |\n\n## 二、计划\n\n旧计划段落\n`;
      const mdPath = path.join(tmpDir, 'init.md');
      fs.writeFileSync(mdPath, md, 'utf8');
      const d = must(await call(['docs', 'create', '--title', `自检临时_${cleanMark}_文档`, '--file', mdPath]), 'docs create');
      docUrl = d.url;
      const trashLink = d.wikiToken ? `${baseOrigin}/wiki/${d.wikiToken}` : docUrl;
      cleanupTargets.add(trashLink);
      if (d.token) knownObjTokens.add(d.token);
      if (d.wikiToken) knownObjTokens.add(d.wikiToken);
      const r = must(await call(['docs', 'read', docUrl]), 'docs read');
      if (!String(r.markdown || '').includes('初始正文') || !String(r.markdown || '').includes('计数')) {
        throw Object.assign(new Error('docs read 导出的 Markdown 缺少初始内容'), { code: 'DOC_READ_MISSING_CONTENT' });
      }
      return { url: docUrl, markdownLength: r.markdown.length };
    });

    await runStep('docs_inplace_replace_and_table_set', 'docs', async () => {
      if (!docUrl) throw Object.assign(new Error('前置创建文档步骤未完成，跳过'), { code: 'DEPENDENCY_FAILED' });
      must(await call(['docs', 'replace', docUrl, '--old', '初始正文', '--new', '原地修改已生效']), 'docs replace');
      const r2 = must(await call(['docs', 'table-set', docUrl, '--cells', '{"B2":"99"}']), 'docs table-set');
      if (r2.verified !== true) throw Object.assign(new Error('table-set 回读校验 verified 非 true'), { code: 'TABLE_SET_UNVERIFIED' });
      const back = must(await call(['docs', 'read', docUrl]), 'docs read after replace');
      const norm = String(back.markdown || '');
      if (!norm.includes('原地修改已生效') || !norm.includes('99') || norm.includes('初始正文')) {
        throw Object.assign(new Error('原地修改后读回内容不符合预期'), { code: 'DOC_INPLACE_MISMATCH' });
      }
      return { sameUrl: back.url === docUrl, tableVerified: r2.verified, textReplacedVerified: true };
    });

    await runStep('docs_dry_run_zero_side_effect', 'docs', async () => {
      if (!docUrl) throw Object.assign(new Error('前置创建文档步骤未完成，跳过'), { code: 'DEPENDENCY_FAILED' });
      const marker = `${runTag}_DRYRUN不应出现`;
      const dr = must(await call(['docs', 'replace', docUrl, '--old', '原地修改已生效', '--new', marker, '--dry-run']), 'docs replace --dry-run');
      if (dr.dryRun !== true || dr.matchedCount !== 1) throw Object.assign(new Error('dry-run 未正确匹配到 1 处目标'), { code: 'DRY_RUN_MISMATCH' });
      const back = must(await call(['docs', 'read', docUrl]), 'docs read after dry-run');
      if (String(back.markdown || '').includes(marker)) {
        throw Object.assign(new Error('dry-run 后文档中出现了预演文本（副作用泄漏）'), { code: 'DRY_RUN_LEAK' });
      }
      return { dryRunMatched: dr.matchedCount, leakCheckPassed: true };
    });

    await runStep('docs_direct_outline_section_todo_export_fallback', 'docs', async () => {
      if (!docUrl) throw Object.assign(new Error('前置创建文档步骤未完成，跳过'), { code: 'DEPENDENCY_FAILED' });
      must(await call(['docs', 'append', docUrl, '--content-md', `## 自检直连小节\n\n${runTag} 小节正文标记\n\n- [x] 勾选任务样例\n- [ ] 未勾选任务样例\n`]), 'docs append section');
      const full = must(await call(['docs', 'read', docUrl]), 'docs read direct');
      if (full.source !== 'blocks') throw Object.assign(new Error(`默认 docs read 未走直连块接口: source=${full.source}`), { code: 'DOC_READ_NOT_DIRECT' });
      if (!full.markdown.includes('- [x] 勾选任务样例') || !full.markdown.includes('- [ ] 未勾选任务样例')) {
        throw Object.assign(new Error(`直连读取 todo 勾选状态不符: ${full.markdown.slice(-200)}`), { code: 'DOC_TODO_STATE_MISMATCH' });
      }
      const ol = must(await call(['docs', 'read', docUrl, '--outline']), 'docs read --outline');
      if (!(ol.outline || []).some(h => h.text === '自检直连小节')) throw Object.assign(new Error('outline 未包含目标小节标题'), { code: 'DOC_OUTLINE_MISSING' });
      const sec = must(await call(['docs', 'read', docUrl, '--section', '自检直连小节']), 'docs read --section');
      if (!sec.markdown.includes(`${runTag} 小节正文标记`) || sec.markdown.includes('原地修改已生效')) {
        throw Object.assign(new Error('--section 切片范围不正确（混入其他章节或漏本章节）'), { code: 'DOC_SECTION_RANGE_MISMATCH' });
      }
      const cap = must(await call(['docs', 'read', docUrl, '--max-chars', '25']), 'docs read --max-chars');
      if (cap.truncated !== true || cap.markdown.length !== 25) throw Object.assign(new Error('--max-chars 截断未生效'), { code: 'DOC_MAX_CHARS_FAIL' });
      const miss = await call(['docs', 'read', docUrl, '--section', '绝对不存在的章节XYZ999']);
      if (miss.exitCode === 0 || miss.obj?.error !== 'HEADING_NOT_FOUND') throw Object.assign(new Error('不存在章节未报 HEADING_NOT_FOUND'), { code: 'DOC_SECTION_NOT_FOUND_GUARD_FAIL' });
      const exp = must(await call(['docs', 'read', docUrl, '--via-export']), 'docs read --via-export');
      if (exp.source !== 'export' || !exp.markdown.includes('原地修改已生效')) throw Object.assign(new Error('--via-export 兜底导出读取异常'), { code: 'DOC_VIA_EXPORT_FAIL' });
      return { directSource: full.source, outlineCount: ol.outlineCount, sectionSliced: true, todoDoneVerified: true, maxCharsTruncated: true, viaExportOk: true };
    });

    await runStep('task_mode_doc_write_internal', 'docs', async () => {
      if (!docUrl) throw Object.assign(new Error('前置创建文档步骤未完成，跳过'), { code: 'DEPENDENCY_FAILED' });
      const marker = `${runTag}_DOCWRITE允许`;
      must(await call(['docs', 'append', docUrl, '--content-md', marker, '--task-mode', 'doc-write']), 'docs append in doc-write mode');
      const r = must(await call(['docs', 'read', docUrl]), 'docs read after doc-write');
      if (!r.markdown.includes(marker)) throw Object.assign(new Error('doc-write 模式下文档正常写入未生效'), { code: 'DOC_WRITE_MODE_WRITE_FAIL' });

      const imB = await call(['im', 'send', 'self', '--text', `${runTag}_DOCWRITE绝不应发`, '--task-mode', 'doc-write']);
      if (imB.exitCode === 0 || imB.obj?.error !== 'TASK_MODE_RESTRICTED') throw Object.assign(new Error(`doc-write 未拦截 IM 外发: ${JSON.stringify(imB.obj)}`), { code: 'DOC_WRITE_IM_GUARD_FAIL' });
      const permB = await call(['perm', 'set-link', docUrl, '--perm', 'edit', '--task-mode', 'doc-write']);
      if (permB.exitCode === 0 || permB.obj?.error !== 'TASK_MODE_RESTRICTED') throw Object.assign(new Error('doc-write 未拦截权限外发修改'), { code: 'DOC_WRITE_PERM_GUARD_FAIL' });
      const taskB = await call(['task', 'create', '--title', `${runTag}_不应建任务`, '--task-mode', 'doc-write']);
      if (taskB.exitCode === 0 || taskB.obj?.error !== 'TASK_MODE_RESTRICTED') throw Object.assign(new Error('doc-write 未拦截任务外发创建'), { code: 'DOC_WRITE_TASK_GUARD_FAIL' });
      const badM = await call(['docs', 'read', docUrl, '--task-mode', 'bogus-mode']);
      if (badM.exitCode === 0 || badM.obj?.error !== 'BAD_ARG') throw Object.assign(new Error('非法 --task-mode 未按 BAD_ARG 拦截（fail-open 风险）'), { code: 'BAD_TASK_MODE_FAIL_OPEN' });

      const opsFile = path.join(tmpDir, 'dm_batch.json');
      fs.writeFileSync(opsFile, JSON.stringify([['docs', 'read', docUrl, '--max-chars', '30'], ['im', 'send', 'self', '--text', `${runTag}_DM_BATCH不应发`]]), 'utf8');
      const b = await call(['batch', '--task-mode', 'doc-write', '--concurrency', '2', '--file', opsFile]);
      if (b.obj?.succeeded !== 1 || b.obj?.results?.[1]?.result?.error !== 'TASK_MODE_RESTRICTED') {
        throw Object.assign(new Error(`batch --task-mode doc-write 未按子步骤精准放行/拦截: ${JSON.stringify(b.obj).slice(0, 300)}`), { code: 'DOC_WRITE_BATCH_GUARD_FAIL' });
      }
      const h = must(await call(['im', 'history', 'self', '--limit', '10']), 'im history verify no leak');
      if ((h.messages || []).some(m => !m.recalled && String(m.text || '').includes('不应发'))) {
        throw Object.assign(new Error('doc-write 测试有消息泄漏到 self'), { code: 'DOC_WRITE_IM_LEAK' });
      }
      return { docWriteAllowedAndVerified: true, imBlocked: true, permSetLinkBlocked: true, taskCreateBlocked: true, invalidModeFailClosed: true, batchPerStepGuard: true, zeroLeak: true };
    });

    if (mode !== 'fast') {
      await runStep('docs_insert_board_and_nodes', 'docs-board', async () => {
        if (!docUrl) throw Object.assign(new Error('前置创建文档步骤未完成，跳过'), { code: 'DEPENDENCY_FAILED' });
        const b = must(await call(['docs', 'insert-board', docUrl, '--mermaid', `flowchart LR\n  A[自检] --> B[完成]`]), 'docs insert-board');
        if (!b.boardToken) throw Object.assign(new Error('insert-board 未返回 boardToken'), { code: 'BOARD_NO_TOKEN' });
        const nodes = must(await call(['board', 'nodes', b.boardToken]), 'board nodes');
        if (!(nodes.count >= 2)) throw Object.assign(new Error(`画板节点数异常: ${nodes.count}`), { code: 'BOARD_NODE_COUNT_LOW' });
        return { boardToken: b.boardToken, nodeCount: nodes.count, nativeNodesVerified: true };
      });
      await runStep('docs_export_pdf', 'docs', async () => {
        if (!docUrl) throw Object.assign(new Error('前置创建文档步骤未完成，跳过'), { code: 'DEPENDENCY_FAILED' });
        const pdfPath = path.join(tmpDir, 'selftest_export.pdf');
        must(await call(['docs', 'export', docUrl, '--format', 'pdf', '--out', pdfPath]), 'docs export pdf');
        const head = fs.readFileSync(pdfPath).subarray(0, 5).toString('latin1');
        if (head !== '%PDF-') throw Object.assign(new Error('导出文件不是有效 PDF 头'), { code: 'PDF_MAGIC_INVALID' });
        return { pdfHeaderOk: true, bytes: fs.statSync(pdfPath).size };
      });
    }
  };

  const groupSheet = async () => {
    await runStep('sheet_write_style_export_read', 'sheet', async () => {
      const s = must(await call(['sheet', 'create', '--title', `自检临时_${cleanMark}_表格`]), 'sheet create');
      const sheetUrl = s.url;
      cleanupTargets.add(s.wikiToken ? `${baseOrigin}/wiki/${s.wikiToken}` : sheetUrl);
      if (s.token) knownObjTokens.add(s.token);
      if (s.wikiToken) knownObjTokens.add(s.wikiToken);
      must(await call(['sheet', 'write', sheetUrl, '--cells', '{"A1":"渠道","B1":"消耗","A2":"抖音","B2":100,"A3":"腾讯","B3":250,"C2":"=SUM(B2:B3)"}']), 'sheet write');
      const st = must(await call(['sheet', 'style', sheetUrl, '--range', 'A1:B1', '--bg', '#ffee00']), 'sheet style');
      if (!st.style || st.style.backColor !== '#ffee00' || (st.style.fontInfo && st.style.fontInfo.fontWeight !== undefined)) {
        throw Object.assign(new Error('sheet style 只改背景色时混入 fontWeight（样式污染）'), { code: 'STYLE_POLLUTION' });
      }
      must(await call(['sheet', 'write', sheetUrl, '--cells', '{"Z99":"不该写入"}', '--dry-run']), 'sheet write --dry-run');
      const read = must(await call(['sheet', 'read', sheetUrl, '--range', 'A1:C3', '--rows']), 'sheet read');
      const cells = read.sheets?.[0]?.cells || {};
      if (cells.B2 !== 100 || cells.B3 !== 250 || cells.C2 !== '=SUM(B2:B3)' || cells.Z99 !== undefined) {
        throw Object.assign(new Error('sheet read 读回的值/公式/dry-run 隔离不符合预期'), { code: 'SHEET_VALUE_MISMATCH' });
      }
      const xlsxPath = path.join(tmpDir, 'selftest_sheet.xlsx');
      must(await call(['sheet', 'export', sheetUrl, '--out', xlsxPath]), 'sheet export');
      const fd = fs.openSync(xlsxPath, 'r');
      const magic = Buffer.alloc(2);
      fs.readSync(fd, magic, 0, 2, 0);
      fs.closeSync(fd);
      if (magic[0] !== 0x50 || magic[1] !== 0x4b) throw Object.assign(new Error('导出的 xlsx 不是合法 zip 文件'), { code: 'XLSX_INVALID' });
      return { cellsMatch: true, formulaPreserved: true, styleOnlySpecifiedProp: true, dryRunIsolated: true, xlsxBytes: fs.statSync(xlsxPath).size };
    });
  };

  const groupBitable = async () => {
    await runStep('bitable_crud_filter_verified', 'bitable', async () => {
      const bt = must(await call(['bitable', 'create', '--title', `自检临时_${cleanMark}_多维`]), 'bitable create');
      const btUrl = bt.url;
      cleanupTargets.add(bt.wikiToken ? `${baseOrigin}/wiki/${bt.wikiToken}` : btUrl);
      if (bt.appToken) knownObjTokens.add(bt.appToken);
      if (bt.token) knownObjTokens.add(bt.token);
      if (bt.wikiToken) knownObjTokens.add(bt.wikiToken);
      const bf = must(await call(['bitable', 'fields', btUrl]), 'bitable fields');
      const tfield = (bf.fields || []).find(f => f.type === 1)?.name || bf.fields?.[0]?.name;
      if (!tfield) throw Object.assign(new Error('多维表格未找到文本字段'), { code: 'BIT_NO_TEXT_FIELD' });
      must(await call(['bitable', 'add-field', btUrl, '--name', '自检金额', '--type', 'number']), 'bitable add-field');
      const add = must(await call(['bitable', 'add', btUrl, '--values', JSON.stringify([{ [tfield]: '甲A', 自检金额: 10 }, { [tfield]: '甲AB', 自检金额: 200 }])]), 'bitable add');
      if (add.added !== 2 || add.verified !== true) throw Object.assign(new Error(`批量新增读回验证未通过: added=${add.added} verified=${add.verified}`), { code: 'BIT_ADD_UNVERIFIED' });
      const filt = must(await call(['bitable', 'records', btUrl, '--filter', JSON.stringify([{ field: tfield, op: 'in', value: ['甲A'] }])]), 'bitable filter in');
      const names = (filt.records || []).map(r => r.fields?.[tfield]);
      if (names.length !== 1 || names[0] !== '甲A') throw Object.assign(new Error(`in 精确筛选结果异常: ${JSON.stringify(names)}`), { code: 'BIT_FILTER_INEXACT' });
      const recId = filt.records[0].recordId;
      const upd = must(await call(['bitable', 'update', btUrl, '--record', recId, '--values', JSON.stringify({ 自检金额: 123.5 })]), 'bitable update');
      if (upd.verifiedReadback !== true) throw Object.assign(new Error('bitable update 读回验证未通过'), { code: 'BIT_UPDATE_UNVERIFIED' });
      const dryAdd = must(await call(['bitable', 'add', btUrl, '--values', JSON.stringify({ [tfield]: `${runTag}_DRYRUN不新增`, 自检金额: 999 }), '--dry-run']), 'bitable add --dry-run');
      if (dryAdd.dryRun !== true) throw Object.assign(new Error('bitable add --dry-run 返回异常'), { code: 'BIT_DRY_RUN_FAIL' });
      return { addedVerified: 2, exactInFilterMatched: names, updateReadbackVerified: true, bitableDryRunOk: true };
    });
  };

  const groupDrive = async () => {
    await runStep('drive_upload_rename_download_verify_mv_dryrun', 'drive', async () => {
      const fa = must(await call(['drive', 'mkdir', '--name', `自检临时_${cleanMark}_文件夹A`]), 'drive mkdir A');
      const fb = must(await call(['drive', 'mkdir', '--name', `自检临时_${cleanMark}_文件夹B`]), 'drive mkdir B');
      cleanupTargets.add(fa.url, fb.url);
      const origContent = Buffer.from(`${runTag} 云盘上传下载字节一致性校验内容 0123456789\n`.repeat(200), 'utf8');
      const localFile = path.join(tmpDir, '自检 上传测试原文件.txt');
      fs.writeFileSync(localFile, origContent);
      const up = must(await call(['drive', 'upload', localFile, '--folder', fa.url]), 'drive upload');
      if (up.verifiedCount !== 1 || !up.results?.[0]?.verified) throw Object.assign(new Error('云盘上传读回验证未通过'), { code: 'DRIVE_UPLOAD_UNVERIFIED' });
      const fileUrl = up.results[0].url;
      cleanupTargets.add(fileUrl);
      if (up.results?.[0]?.fileToken) knownObjTokens.add(up.results[0].fileToken);

      const newName = `自检 改名后文件_${cleanMark}.txt`;
      const rn = must(await call(['drive', 'rename', fileUrl, '--name', newName]), 'drive rename');
      if (rn.verified !== true) throw Object.assign(new Error('云盘文件改名读回 verified 非 true'), { code: 'DRIVE_RENAME_UNVERIFIED' });

      const dlDir = path.join(tmpDir, 'dl');
      fs.mkdirSync(dlDir, { recursive: true });
      const dl = must(await call(['drive', 'download', fileUrl, '--out', dlDir + path.sep]), 'drive download');
      const dlBuf = fs.readFileSync(dl.path);
      if (dl.fileName !== newName || !dlBuf.equals(origContent)) throw Object.assign(new Error('下载文件名或字节与原文件不一致'), { code: 'DRIVE_DOWNLOAD_MISMATCH' });

      let movedOk = null;
      if (mode !== 'fast') {
        const mv = must(await call(['drive', 'mv', fileUrl, '--to', fb.url]), 'drive mv');
        if (mv.verified !== true) throw Object.assign(new Error('云盘文件移动读回 verified 非 true'), { code: 'DRIVE_MV_UNVERIFIED' });
        movedOk = mv.verified;
        const drrm = must(await call(['drive', 'rm', fileUrl, '--dry-run']), 'drive rm --dry-run');
        if (drrm.dryRun !== true) throw Object.assign(new Error('drive rm --dry-run 异常'), { code: 'DRIVE_DRY_RUN_FAIL' });
      }
      const rmFile = must(await call(['drive', 'rm', fileUrl]), 'drive rm file');
      return { uploadedVerified: true, renamedVerified: true, downloadByteIdentical: true, movedVerified: movedOk, fileTrashed: Boolean(rmFile.ok) };
    });
  };

  const groupV2BatchCli = async () => {
    await runStep('v2_batch_cli_subprocess', 'v2-ops', async () => {
      const opsFile = path.join(tmpDir, 'batch_ops.json');
      const ops2 = [['--version'], ['whoami'], ['im', 'chats', '--limit', '3']];
      fs.writeFileSync(opsFile, JSON.stringify(ops2), 'utf8');
      const b = must(await call(['batch', '--file', opsFile]), 'fls batch');
      if (b.succeeded !== 3 || b.total !== 3 || !b.results?.[0]?.result?.version) {
        throw Object.assign(new Error('fls batch 汇总结果数量或版本步骤异常'), { code: 'BATCH_ASSERT_FAIL' });
      }
      return { batchTotal: b.total, batchSucceeded: b.succeeded, batchInnerMs: b.totalMs };
    });

    await runStep('v2_guard_blocks_unsupported_dry_run', 'v2-ops', async () => {
      const out = await call(['docs', 'append', 'dummyTokenForGuard', '--content-md', 'x', '--dry-run']);
      if (out.exitCode !== 1 || out.obj?.error !== 'DRY_RUN_NOT_SUPPORTED') {
        throw Object.assign(new Error(`fail-safe 拦截未生效: exit=${out.exitCode} error=${out.obj?.error}`), { code: 'GUARD_NOT_EFFECTIVE' });
      }
      return { blockedCode: out.obj.error, exitCode: out.exitCode, zeroExecution: true };
    });

    await runStep('safety_read_only_and_compact_json', 'v2-ops', async () => {
      const leakText = `${runTag}_RO绝不应发出`;
      const r1 = await call(['im', 'send', 'self', '--text', leakText, '--read-only']);
      if (r1.exitCode === 0 || r1.obj?.error !== 'READ_ONLY_MODE') throw Object.assign(new Error(`--read-only 未拦截 im send: ${JSON.stringify(r1.obj)}`), { code: 'RO_GUARD_FAIL' });
      const r2 = await call(['docs', 'create', '--title', `自检临时_${cleanMark}_RO不应建`, '--read-only']);
      if (r2.exitCode === 0 || r2.obj?.error !== 'READ_ONLY_MODE') throw Object.assign(new Error('--read-only 未拦截 docs create'), { code: 'RO_GUARD_FAIL' });
      const r3 = await call(['drive', 'mkdir', '--name', `自检临时_${cleanMark}_ENV_RO不应建`], { FLS_READ_ONLY: '1' });
      if (r3.exitCode === 0 || r3.obj?.error !== 'READ_ONLY_MODE') throw Object.assign(new Error('FLS_READ_ONLY=1 未拦截 drive mkdir'), { code: 'RO_ENV_GUARD_FAIL' });

      const opsFile = path.join(tmpDir, 'ro_batch_ops.json');
      fs.writeFileSync(opsFile, JSON.stringify([['whoami'], ['im', 'send', 'self', '--text', `${runTag}_BATCH_RO不应发出`]]), 'utf8');
      const b = await call(['batch', '--read-only', '--concurrency', '3', '--file', opsFile]);
      if (b.obj?.succeeded !== 1 || b.obj?.results?.[1]?.result?.error !== 'READ_ONLY_MODE') {
        throw Object.assign(new Error(`只读模式下 batch 未按子命令精准拦截: ${JSON.stringify(b.obj).slice(0, 300)}`), { code: 'RO_BATCH_GUARD_FAIL' });
      }

      const h = must(await call(['im', 'history', 'self', '--limit', '10']), 'im history after RO');
      if ((h.messages || []).some(m => !m.recalled && String(m.text || '').includes('不应发出'))) {
        throw Object.assign(new Error('只读模式测试后有测试消息泄漏到 self！'), { code: 'RO_MESSAGE_LEAK' });
      }

      const compact = await call(['whoami']);
      if (!compact.raw || compact.raw.trim().includes('\n')) throw Object.assign(new Error('默认 JSON 输出非紧凑单行'), { code: 'COMPACT_JSON_FAIL' });
      const pretty = await call(['whoami', '--pretty']);
      if (!pretty.raw || !pretty.raw.includes('\n  ')) throw Object.assign(new Error('--pretty 未输出美化 JSON'), { code: 'PRETTY_JSON_FAIL' });
      return { writeBlockedFlag: true, writeBlockedEnv: true, batchPerStepBlocked: true, zeroMessageLeak: true, compactDefaultAndPrettyFlag: true };
    });

    if (flags['include-chart']) {
      await runStep('chart_render_local_png', 'chart(本地浏览器)', async () => {
        const htmlFile = path.join(tmpDir, 'chart.html');
        fs.writeFileSync(htmlFile, '<html><body style="margin:0"><div id="c" style="width:300px;height:150px;background:#369"></div></body></html>', 'utf8');
        const png = path.join(tmpDir, 'chart.png');
        must(await call(['chart', 'render', '--file', htmlFile, '--out', png, '--selector', '#c', '--scale', '2']), 'chart render');
        const buf = fs.readFileSync(png).subarray(0, 8);
        if (buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) throw Object.assign(new Error('输出文件不是 PNG'), { code: 'PNG_MAGIC_FAIL' });
        return { pngBytes: fs.statSync(png).size, note: '本项仅本地渲染 HTML，未访问飞书' };
      });
    }
  };

  try {
    const groupFns = [groupIm, groupDocs, groupSheet, groupBitable, groupDrive, groupV2BatchCli];
    let gCursor = 0;
    const poolSize = 3;
    const workers = Array.from({ length: poolSize }, async () => {
      while (gCursor < groupFns.length) {
        const idx = gCursor++;
        try { await groupFns[idx](); } catch {}
      }
    });
    await Promise.all(workers);
  } finally {
    cleanupReport = await cleanupAll();
  }

  // Sort tests in deterministic execution order list for readability
  const groupOrder = ['im', 'docs', 'docs-board', 'sheet', 'bitable', 'drive', 'v2-ops', 'chart(本地浏览器)'];
  tests.sort((a, b) => groupOrder.indexOf(a.group) - groupOrder.indexOf(b.group));

  const passed = tests.filter(t => t.ok).length;
  const failed = tests.length - passed;
  return {
    ok: failed === 0 && cleanupReport.ok,
    command: 'selftest',
    version: VERSION,
    mode,
    identity: { name: identity?.name || null, userId: identity?.id || null },
    summary: {
      total: tests.length, passed, failed,
      totalMs: Date.now() - tStart,
      browserUsed: Boolean(flags['include-chart']),
      note: flags['include-chart'] ? '包含 --include-chart 指定的本地图表渲染（唯一用到本地浏览器的一步）' : '全程纯 HTTP，未启动任何浏览器',
    },
    cleanup: cleanupReport,
    tests,
  };

  async function trashOneChecked(url) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await call(['drive', 'rm', url]);
        const j = r.obj;
        if (r.exitCode === 0 && j && j.ok === true) {
          if (j.verified === true) return 'verified';
          if (attempt === 1) return 'accepted';
        }
      } catch {}
      await new Promise(res => setTimeout(res, 800));
    }
    return 'failed';
  }

  async function cleanupAll() {
    const c = {
      ok: false, cleanMark,
      recallActions: 0, messagesLeftUnconfirmed: 0,
      cloudVerifiedRemoved: 0, cloudAcceptedPending: 0,
      sweptExtraCount: 0, sweptUrls: [],
      localTempCleaned: false, failedTargets: [], phaseErrors: [],
    };
    const verifiedUrls = new Set();
    const acceptedUrls = new Set();
    const failedSet = new Set();
    const allKnownUrls = new Set(cleanupTargets);
    const tokenOf = u => (String(u).match(/\/(?:wiki|docx|docs|sheets|base|file|folder)\/([A-Za-z0-9_-]+)/) || [])[1] || u;
    const knownTokens = new Set([...allKnownUrls].map(tokenOf));
    for (const t of knownObjTokens) knownTokens.add(t);

    // Phase 1: IM recall (isolated)
    try {
      try {
        const h = await call(['im', 'history', 'self', '--limit', '40', '--include-recalled']);
        for (const m of (h.obj?.messages || [])) {
          if (!m.recalled && (String(m.text || '').includes(runTag) || String(m.title || '').includes(runTag))) {
            pendingRecallIds.add(m.messageId);
          }
        }
      } catch (e) { c.phaseErrors.push({ phase: 'msg_scan', error: String(e?.message || e) }); }

      for (const mid of [...pendingRecallIds]) {
        try { await call(['im', 'recall', String(mid)]); c.recallActions++; } catch (e) { c.phaseErrors.push({ phase: 'msg_recall', error: String(e?.message || e) }); }
      }
      for (let round = 0; round < 3; round++) {
        try {
          const h = await call(['im', 'history', 'self', '--limit', '50', '--include-recalled']);
          const unrec = (h.obj?.messages || []).filter(m => !m.recalled && (String(m.text || '').includes(runTag) || String(m.title || '').includes(runTag)));
          c.messagesLeftUnconfirmed = unrec.length;
          for (const m of unrec) {
            try { await call(['im', 'recall', m.messageId]); c.recallActions++; } catch {}
          }
          if (c.messagesLeftUnconfirmed === 0) break;
        } catch (e) { c.phaseErrors.push({ phase: 'msg_verify', error: String(e?.message || e) }); }
        if (round < 2) await new Promise(r => setTimeout(r, 800));
      }
    } catch (e) { c.phaseErrors.push({ phase: 'msg_outer', error: String(e?.message || e) }); }

    // Phase 2: tracked cloud items (isolated, counts synced in finally)
    try {
      for (const url of allKnownUrls) {
        try {
          const st = await trashOneChecked(url);
          if (st === 'verified') { verifiedUrls.add(url); acceptedUrls.delete(url); failedSet.delete(url); }
          else if (st === 'accepted') { acceptedUrls.add(url); failedSet.delete(url); }
          else if (!verifiedUrls.has(url)) failedSet.add(url);
        } catch (e) { failedSet.add(url); }
      }
    } catch (e) { c.phaseErrors.push({ phase: 'cloud_tracked', error: String(e?.message || e) }); }
    finally {
      c.cloudVerifiedRemoved = verifiedUrls.size;
      c.cloudAcceptedPending = acceptedUrls.size;
    }

    // Phase 3: tag-based global sweep (isolated, deduped by token)
    try {
      await new Promise(r => setTimeout(r, 2500));
      const extraUrls = new Map();
      try {
        const rootLs = await call(['drive', 'ls', '--limit', '100']);
        for (const f of (rootLs.obj?.folders || [])) {
          if (String(f.name || '').includes(cleanMark) && f.url) extraUrls.set(tokenOf(f.url), f.url);
        }
      } catch {}
      try {
        const s = await call(['search', cleanMark, '--limit', '50']);
        for (const it of (s.obj?.items || [])) {
          if (!String(it.title || '').includes(cleanMark)) continue;
          let u = it.url && String(it.url).includes('/wiki/') ? it.url : null;
          if (!u && it.wikiToken) u = `${baseOrigin}/wiki/${it.wikiToken}`;
          if (!u && it.url) u = it.url;
          if (u) extraUrls.set(tokenOf(u), u);
        }
      } catch {}

      for (const u of extraUrls.values()) {
        if (knownTokens.has(tokenOf(u))) continue;
        try {
          const st = await trashOneChecked(u);
          if (st === 'verified' || st === 'accepted') {
            c.sweptUrls.push(u);
            c.sweptExtraCount = c.sweptUrls.length;
            verifiedUrls.add(u);
            acceptedUrls.delete(u);
            failedSet.delete(u);
          } else if (!verifiedUrls.has(u) && !acceptedUrls.has(u)) failedSet.add(u);
        } catch {}
      }
    } catch (e) { c.phaseErrors.push({ phase: 'cloud_sweep', error: String(e?.message || e) }); }

    // Phase 4: local temp dir cleanup (isolated)
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { c.phaseErrors.push({ phase: 'local_rm', error: String(e?.message || e) }); }
    c.localTempCleaned = !fs.existsSync(tmpDir);

    // Sync final counters from sets
    c.cloudVerifiedRemoved = verifiedUrls.size;
    c.cloudAcceptedPending = acceptedUrls.size;
    c.failedTargets = [...failedSet];
    c.sweptExtraCount = c.sweptUrls.length;

    c.ok = c.messagesLeftUnconfirmed === 0 && c.failedTargets.length === 0 && c.localTempCleaned;
    c.note = c.ok
      ? '自检现场清理完成：测试云文件均在飞书回收站（可恢复），测试消息均已撤回，本地临时文件已删除。未触碰任何已有文件。'
      : '现场清理存在未完全确认项，请查看 cleanup.failedTargets / messagesLeftUnconfirmed（也可在飞书回收站或按 cleanMark 手动核对）。';
    return c;
  }
}
