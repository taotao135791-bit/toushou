import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function createWhiteboardEngine(deps) {
  const { api, CliError, baseOrigin, getUserId, genBlockId, docEngine } = deps;
  let cachedTicket = null;
  let ticketAt = 0;

  async function getTicket() {
    if (cachedTicket && Date.now() - ticketAt < 4 * 60 * 1000) return cachedTicket;
    const { json } = await api('/space/api/pandora_ws/ws_ticket/', { method: 'POST', body: { business_type: '' } });
    const t = json?.data?.ticket;
    if (!t) throw new CliError('WB_TICKET_FAIL', '获取画板协作 ticket 失败', { detail: json });
    cachedTicket = t;
    ticketAt = Date.now();
    return t;
  }

  async function getBaseSeq(boardToken) {
    const { json } = await api(`/space/api/whiteboard/block/op?blockToken=${encodeURIComponent(boardToken)}&startSeq=1&endSeq=10000&reqVersion=1`);
    const ops = json?.data?.ops || [];
    if (ops.length) {
      const mx = Math.max(...ops.map(o => Number(o.seq ?? o.payload?.meta?.seq ?? 0)));
      if (mx > 0) return mx;
    }
    const { json: bj } = await api(`/space/api/whiteboard/block?blockToken=${encodeURIComponent(boardToken)}&reqVersion=1`);
    const av = Number(bj?.data?.meta?.appliedVersion || bj?.data?.meta?.version || 0);
    return av > 0 ? av : 2;
  }

  async function sendBoardOps(boardToken, hostDocId, hostType, opsData, userId) {
    const ticket = await getTicket();
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const baseSeq = await getBaseSeq(boardToken);
      const memberId = Math.floor(1e13 + Math.random() * 9e13);
      const reqNum = Math.floor(Math.random() * 90000 + 1000);
      const ctxObj = { os: 'mac', app_version: '2.0.1.8586', os_version: '10.15.7', platform: 'web', request_id: crypto.randomUUID().replace(/-/g, '') };
      const contextHeader = Object.entries(ctxObj).map(([k, v]) => `${k}=${v}`).join(';');
      const body = {
        data: {
          member_id: memberId,
          user_ticket: ticket,
          uplink: {
            payload: { body: { data: opsData }, meta: { deviceId: String(memberId), userId: String(userId), type: 20 } },
            whiteboardToken: boardToken, baseSeq, opId: crypto.randomUUID(), editTime: Date.now(), pkgVersion: 1,
          },
        },
        type: 'doc',
        entities: [{ isNewProtocol: true, resource_type: 'structure', route_key: boardToken, route_type: 'token', token: boardToken, type: 'WHITEBOARD' }],
        version: 2, req_id: reqNum, context: ctxObj,
      };
      const { json } = await api(`/space/api/whiteboard/user_change?member_id=${memberId}`, {
        method: 'POST', body,
        headers: {
          'path': '/api/whiteboard/user_change', 'Req-Version': '1', 'req_id': String(reqNum),
          'context': contextHeader, 'user_agent': 'Mozilla/5.0',
          'docs-host-type': hostType || 'Doc', 'docs-host-id': String(hostDocId || boardToken),
          'doc-biz': 'Lark', 'doc-os': 'mac', 'doc-platform': 'web',
          'Referer': `${baseOrigin}/${hostType === 'Wiki' ? 'wiki' : 'docx'}/${hostDocId || boardToken}`,
        },
      });
      const code = json?.codeMsg?.code ?? json?.code;
      if (code === 0 || json?.seq !== undefined && code === undefined) return { seq: json.seq, raw: json };
      lastErr = new CliError(code || 'WB_OP_FAIL', json?.codeMsg?.message || json?.msg || '画板节点写入失败', { detail: json });
      if (code === 4002000 || code === 4002001) { await new Promise(r => setTimeout(r, 250 * (attempt + 1))); continue; }
      throw lastErr;
    }
    throw lastErr || new CliError('WB_OP_FAIL', '画板节点写入重试失败');
  }

  async function getRawNodes(boardToken) {
    const { json } = await api(`/space/api/whiteboard/block?blockToken=${encodeURIComponent(boardToken)}&reqVersion=1`);
    return json?.data?.nodes || [];
  }

  function summarizeNode(n) {
    const info = n.info || {};
    const b = info.baseV2 || {};
    return {
      id: n.id,
      text: info.textV2?.text ?? null,
      shapeType: info.compositeShape?.shapeType ?? null,
      isConnector: Boolean(info.connectorV2),
      x: b.x ?? null, y: b.y ?? null, width: b.width ?? null, height: b.height ?? null,
      ...(info.connectorV2 ? { startObjectId: info.connectorV2.startObject?.objectId || null, endObjectId: info.connectorV2.endObject?.objectId || null } : {}),
    };
  }

  async function createBoardInDoc(docToken, opts = {}) {
    const userId = await getUserId();
    const { pageId, rootKey, pageChildren, pageVersion, blocks } = await docEngine.listBlocks(docToken);
    const rootId = rootKey || pageId;
    const blockId = genBlockId();
    const { json: cr } = await api('/space/api/whiteboard/block/create', {
      method: 'POST', body: { baseToken: pageId, blockId, baseTokenType: 22, reqVersion: 1 },
      headers: { Referer: `${baseOrigin}/docx/${pageId}` },
    });
    const boardToken = cr?.data?.blockToken;
    if (!boardToken) throw new CliError('WB_CREATE_FAIL', cr?.msg || '创建画板 token 失败', { detail: cr });

    let targetIdx = pageChildren.length;
    if (opts.index !== undefined && opts.index !== null) targetIdx = Math.max(0, Math.min(pageChildren.length, Number(opts.index)));
    else if (opts.afterBlockId) {
      const idx = pageChildren.indexOf(String(opts.afterBlockId));
      if (idx === -1) throw new CliError('BLOCK_NOT_FOUND', '未找到指定块: ' + opts.afterBlockId);
      targetIdx = idx + 1;
    } else if (opts.afterText) {
      const b = blocks.find(x => x.text && x.text.includes(String(opts.afterText)));
      if (!b) throw new CliError('TEXT_NOT_FOUND', '未找到包含锚点文字「' + opts.afterText + '」的顶层块');
      targetIdx = b.index + 1;
    }

    const changeMap = {
      [rootId]: { id: rootId, version: pageVersion, payload: { ops: [{ p: ['children', targetIdx], action: { li: blockId } }] } },
      [blockId]: {
        id: blockId, version: 0,
        payload: { ops: [
          { p: [], action: { oi: { parent_id: rootId, type: 'whiteboard', children: [], comments: [], revisions: [], author: String(userId), token: '' } } },
          { p: ['token'], action: { od: '', oi: boardToken } },
        ] },
      },
    };
    await docEngine.postUserChange(docToken, changeMap, 'insert whiteboard block');
    await new Promise(r => setTimeout(r, 500));
    const after = await docEngine.fetchBlockMap(docToken);
    const blk = after.blockMap?.[blockId];
    const blkData = blk?.data || blk || {};
    const inRoot = (after.blockMap[after.pageId]?.data?.children || after.blockMap[after.pageId]?.children || []).includes(blockId);
    if (!blk || (blkData.token && blkData.token !== boardToken)) {
      throw new CliError('WB_ATTACH_VERIFY_FAIL', '画板块写入后未在文档结构中确认', { blockId, boardToken });
    }
    return { blockId, boardToken, docToken: after.pageId || docToken, pageId: rootId, inRoot, index: targetIdx };
  }

  async function parseCode(boardToken, code, syntax) {
    const syntaxNum = syntax === 'plantuml' || syntax === 'puml' || Number(syntax) === 1 ? 1 : 2;
    const { json } = await api('/space/api/whiteboard/parse_syntax?reqVersion=1', {
      method: 'POST', body: { code: String(code), blockToken: boardToken, syntax: syntaxNum, reqVersion: 1, parseType: 0 },
    });
    if (json.code !== 0 || !json.data?.data) throw new CliError('WB_PARSE_FAIL', json.msg || 'Mermaid/PlantUML 解析失败（请检查语法）', { detail: json });
    let parsed;
    try { parsed = JSON.parse(json.data.data); } catch (e) { throw new CliError('WB_PARSE_JSON', '解析结果反序列化失败: ' + e.message); }
    const nodes = parsed.nodes || [];
    const groupNum = Math.floor(10000 + Math.random() * 89999);
    const idMap = new Map();
    nodes.forEach((n, i) => {
      const prefix = String(n.id).startsWith('c') ? 'c' : 'o';
      idMap.set(String(n.id), `${prefix}${groupNum}:${i + 1}`);
    });
    let s = JSON.stringify(nodes);
    for (const [oldId, newId] of idMap.entries()) {
      s = s.split(JSON.stringify(oldId)).join(JSON.stringify(newId));
    }
    return { nodes: JSON.parse(s), syntaxNum };
  }

  async function clearBoard(boardToken, hostDocId, hostType, userId) {
    const cur = await getRawNodes(boardToken);
    if (!cur.length) return { deletedNodes: 0, remaining: 0 };
    const dels = cur.map(n => ({ nodeDelete: { id: n.id, path: [], index: 0 }, type: 3 }));
    for (let i = 0; i < dels.length; i += 80) {
      await sendBoardOps(boardToken, hostDocId, hostType, { nodeOperations: dels.slice(i, i + 80), type: 20, extData: { actionTriggerSource: 0 } }, userId);
    }
    await new Promise(r => setTimeout(r, 900));
    const after = await getRawNodes(boardToken);
    return { deletedNodes: cur.length - after.length, remaining: after.length };
  }

  async function draw(boardToken, opts = {}) {
    const code = opts.code ?? opts.mermaid ?? opts.plantuml;
    if (!code) throw new CliError('MISSING_CODE', '请提供 Mermaid 或 PlantUML 源码');
    const syntax = opts.syntax || (opts.plantuml ? 'plantuml' : 'mermaid');
    const userId = await getUserId();
    const hostDocId = opts.hostDocId || boardToken;
    const hostType = opts.hostType || 'Doc';
    let cleared = null;
    if (opts.append !== true) cleared = await clearBoard(boardToken, hostDocId, hostType, userId);
    const { nodes } = await parseCode(boardToken, code, syntax);
    if (!nodes.length) throw new CliError('WB_EMPTY_PARSE', '未解析出任何画板节点（请检查 Mermaid/PlantUML 语法）');
    const curCount = opts.append === true ? (await getRawNodes(boardToken)).length : 0;
    for (let i = 0; i < nodes.length; i += 80) {
      const batch = nodes.slice(i, i + 80).map((n, j) => ({ nodeCreate: { id: n.id, index: curCount + i + j, data: n.info }, type: 2 }));
      await sendBoardOps(boardToken, hostDocId, hostType, { nodeOperations: batch, type: 20, extData: { actionTriggerSource: 0 } }, userId);
    }
    await new Promise(r => setTimeout(r, 1000));
    const afterNodes = await getRawNodes(boardToken);
    return {
      boardToken, syntax: syntax === 'plantuml' || syntax === 1 ? 'plantuml' : 'mermaid',
      parsedNodes: nodes.length, boardNodeCount: afterNodes.length,
      cleared, nodeIds: nodes.map(n => n.id),
    };
  }

  async function deleteNodes(boardToken, ids, hostDocId, hostType) {
    const list = (Array.isArray(ids) ? ids : String(ids).split(',')).map(s => String(s).trim()).filter(Boolean);
    if (!list.length) throw new CliError('MISSING_NODE_IDS', '请提供要删除的画板节点 ID');
    const userId = await getUserId();
    const dels = list.map(id => ({ nodeDelete: { id, path: [], index: 0 }, type: 3 }));
    for (let i = 0; i < dels.length; i += 80) {
      await sendBoardOps(boardToken, hostDocId || boardToken, hostType || 'Doc', { nodeOperations: dels.slice(i, i + 80), type: 20, extData: { actionTriggerSource: 0 } }, userId);
    }
    await new Promise(r => setTimeout(r, 900));
    const after = await getRawNodes(boardToken);
    const leftIds = after.map(n => n.id);
    return { requested: list.length, deleted: list.filter(id => !leftIds.includes(id)).length, boardNodeCount: after.length };
  }

  async function updateNodes(boardToken, updates, hostDocId, hostType) {
    if (!updates.length) throw new CliError('MISSING_UPDATES', '请提供节点更新列表');
    const userId = await getUserId();
    const cur = await getRawNodes(boardToken);
    const curMap = new Map(cur.map(n => [n.id, n]));
    const ops = [];
    for (const u of updates) {
      const id = String(u.id || u.nodeId || '');
      if (!id || !curMap.has(id)) throw new CliError('WB_NODE_NOT_FOUND', '画板中不存在节点: ' + id);
      const cap = u.cap && typeof u.cap === 'object' ? { ...u.cap } : {};
      if (u.text !== undefined) {
        cap.textV2 = { text: String(u.text), overrideInfo: { characterStyleOverrides: { data: [] }, styleOverrideTable: { data: {} } } };
      }
      if (u.x !== undefined || u.y !== undefined || u.width !== undefined || u.height !== undefined || u.angle !== undefined) {
        const b = curMap.get(id)?.info?.baseV2 || {};
        cap.baseV2 = { ...(cap.baseV2 || {}) };
        if (u.x !== undefined) cap.baseV2.x = Number(u.x);
        if (u.y !== undefined) cap.baseV2.y = Number(u.y);
        if (u.width !== undefined) cap.baseV2.width = Number(u.width);
        if (u.height !== undefined) cap.baseV2.height = Number(u.height);
        cap.baseV2.angle = u.angle !== undefined ? Number(u.angle) : Number(b.angle || 0);
      }
      if (u.data && typeof u.data === 'object' && !Object.keys(cap).length) {
        if (u.data.textV2) cap.textV2 = u.data.textV2;
        if (u.data.baseV2) cap.baseV2 = u.data.baseV2;
      }
      if (!Object.keys(cap).length) throw new CliError('WB_EMPTY_UPDATE', `节点 ${id} 没有要更新的字段（支持 text/x/y/width/height/cap）`);
      ops.push({ nodeUpdate: { ids: [], cap, type: 0, paths: [{ path: [id] }] }, type: 1 });
    }
    for (let i = 0; i < ops.length; i += 50) {
      await sendBoardOps(boardToken, hostDocId || boardToken, hostType || 'Doc', { nodeOperations: ops.slice(i, i + 50), type: 20, extData: { actionTriggerSource: 0 } }, userId);
    }
    await new Promise(r => setTimeout(r, 900));
    const after = await getRawNodes(boardToken);
    const afterMap = new Map(after.map(n => [n.id, summarizeNode(n)]));
    return { updated: updates.length, boardNodeCount: after.length, nodes: updates.map(u => afterMap.get(String(u.id || u.nodeId)) || null) };
  }

  async function exportBoard(boardToken, format = 'pdf', outPath = null) {
    const fmt = String(format || 'pdf').toLowerCase();
    const exportType = fmt === 'svg' ? 1 : fmt === 'pdf' ? 2 : Number(format);
    if (![1, 2].includes(exportType)) throw new CliError('BAD_EXPORT_FORMAT', '画板导出支持 svg 或 pdf（exportType 1/2）');
    const { json: ex } = await api(`/space/api/whiteboard/block/export?blockToken=${encodeURIComponent(boardToken)}&exportType=${exportType}`);
    const taskId = ex?.data?.taskID || ex?.taskID || ex?.data?.taskId;
    if (!taskId) throw new CliError('WB_EXPORT_CREATE_FAIL', ex?.msg || '创建画板导出任务失败', { detail: ex });
    let status = null;
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, i === 0 ? 250 : 450));
      const { json: st } = await api(`/space/api/whiteboard/block/export_status?blockToken=${encodeURIComponent(boardToken)}&taskID=${encodeURIComponent(taskId)}`);
      status = st?.status ?? st?.data?.status;
      if (status === 2 || status === 3) break;
    }
    if (status !== 2) throw new CliError('WB_EXPORT_FAIL', '画板导出任务未完成或失败（status=' + status + '）');
    const { buf } = await api(`/space/api/whiteboard/block/export_result?blockToken=${encodeURIComponent(boardToken)}&taskID=${encodeURIComponent(taskId)}`, { raw: true });
    const dest = outPath ? path.resolve(String(outPath)) : path.resolve(`${boardToken}.${exportType === 1 ? 'svg' : 'pdf'}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    return { path: dest, format: exportType === 1 ? 'svg' : 'pdf', bytes: buf.length };
  }

  return { createBoardInDoc, getRawNodes, summarizeNode, parseCode, draw, deleteNodes, updateNodes, clearBoard, exportBoard, getBaseSeq, sendBoardOps };
}
