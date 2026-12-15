'use strict';

// 只解析源码，不执行页面脚本。Node 内置 Acorn 的位置变化时可使用独立包。
let acorn;
try {
  acorn = require('internal/deps/acorn/acorn/dist/acorn');
} catch {
  try {
    acorn = require('acorn');
  } catch {
    console.error('无法加载 Acorn，请检查 Node 版本或安装本地 acorn 包。');
    process.exit(1);
  }
}

// 迁出业务后下调对应上限。exports 按不同属性计，包含同名函数的显式导出。
const LIMITS = {
  'app.js': { declarations: 222, exports: 3, api: 0, fetch: 0, bindListeners: 0 },
};
const LABELS = {
  declarations: '顶层声明', exports: '全局属性', api: 'api 调用',
  fetch: 'fetch 调用', bindListeners: 'bind 内的事件监听',
};
const PUBLIC_FUNCTIONS = new Set([
  'api', 'apiErr', 'opFetchJson', 'opWithTimeout', 'esc', 'fmtSize', 'fmtTime',
  'opById', 'toast', 'openSrcModal', 'closeSrcModal', 'openLibModal', 'closeLibModal',
  'opClaimModal', 'opModalVisible', 'opModalMatches', 'opModalSeq', 'opModalSame',
  'rememberModalFocus', 'opProgressHtml', 'opProgressPaint', 'opRevealProgressIn',
  'opTrackJob', 'opPollJobStatus', 'opSessionGet', 'opTaskLoop', 'opRunCreate',
  'runWithProgress', 'repaintOp', 'resumeOp', 'detachOp', 'connectEvents',
  'onDirty', 'flushDirty', 'pollDirty', 'initDirtyBaseline',
  'loadLibrary', 'loadStats', '_libMarkKeys', 'renderLibrary', 'renderLibraryInner',
  '_libRenderSig', 'renderLibPagers', 'goLibPage', 'goLibPageFromInput',
  'renderWorksGrid', 'renderWorksList', 'renderImageList', 'renderImageGrid',
  'statsJumpToLibrary', 'setLibView', 'setLibDataView', 'libOnlyThisWork',
  'loadLibFacets', 'makeCombo', 'initGalleryFilterLayout', 'libSelectionContext',
  'syncLibSelUI', 'libToggleSel', 'initBoxSelect', 'libFilterByAuthor',
  'libFilterByAuthors', 'libFocusArtwork',
  'openLibEdit', 'openLibTags', 'saveLibEdit', 'saveLibTags', 'makeEditAuthorCombo',
  'askAuthorConflict', 'openBatchEdit', 'saveBatchEdit', 'batchPlacementRetry',
  'parsePageKey', 'libDeleteOne', 'libDeletePage', 'libBatchDelete',
  'openMergeImages', 'openSplitImages', 'saveMergeImages', 'saveSplitImages',
  'loadTrash', 'loadTrashBadge', 'trashRestoreAll', 'trashPurgeAll',
  'startTrashRestoreAll', 'loadTrashRestoreTask',
  'libSync', 'requestDiskSync', 'paintLibHealth', 'manualSyncDisk', 'showSyncResult',
  'importLocalImages', 'importStartRun', 'openMissingCleanup', 'applyMissingCleanup',
  'loadMissTask', 'openNormalizePreview', 'normalizePreviewStart', 'normalizeApplyStart',
  'loadIngestFormat', 'openJpgConvert', 'applyJpgConvert', 'retryJpgRecycle',
  'openTidyPreview', 'applyTidy', 'dedupDups',
  'openCheckPanel', 'startLibraryCheck', 'refreshCheckStatus', 'loadCheckReport',
  'loadLastSelfCheck', 'openCheckReport', 'openCheckItems', 'renderCheckReport',
  'chkRun', 'chkIgnore', 'susAssignAuthor', 'repairWorks', 'repairOneWork',
  'libBatchRepair', 'chkRepairGroup', 'batchSourceSearch', 'applyBatchSource',
  'applyAllBatchSource', 'renderBatchSourceResult', 'sourceSearch', 'runSourceSearch',
  'renderGallerySearchResult', 'saveSourceUrl', 'claimPixiv', 'claimSectionHtml',
  'startClaimBatch', 'pollClaimBatch',
  'openBackupCenter', 'bkPollJob', 'doBackup', 'compareDbBackup', 'restoreDbBackup',
  'saveAsDbBackup', 'compareBackup', 'restoreBackup', 'loadOperations', 'clearOperations',
  'filterOps', 'paintOps', 'setLastAction', 'paintSmartRefresh', 'runRefreshJob',
  'renderRefreshStatus', 'retryRefreshJob', 'smartRefresh', 'refreshAfterJob',
  'loadAuthors', 'renderAuthors', 'authorsPickClick', 'authorsBatchFollow',
  'authorsRefreshAllFollow', 'authorsRefreshAllStatus', 'authorsRunAction',
  'authorsOnAccountChanged', 'showAuthorDetail', 'openAuthorDetail', 'authorWorksPage',
  'renderAuthorWorks', 'renderAuthorCard', 'editAuthor', 'refreshAuthor',
  'saveAuthorEdit', 'bindAuthorPixiv', 'openReconcile', 'reloadReconcile',
  'paintReconcile', 'authorFollowHtml', 'toggleFollowAuthor',
  'hydrateAuthorFollowStates', 'hydrateFollowButtons', 'openAuthorDuplicates',
  'mergeAuthorGroup',
  'doSearch', 'renderSearch', 'setSearchScope', 'splitAiWorks', 'backToFeed',
  'loadFeed', 'renderFeed', 'setFeedKind', 'keywordWorksPage', 'keywordPagerHtml',
  'netThumbSrc', 'netThumbAttach', 'netThumbReset', 'netThumbLoad', 'netThumbError',
  'netThumbEagerCount', 'netThumbNodeCurrent',
  'canRedownload', 'cartActionHtml', 'decorateCartButtons', 'addArtworkToCart',
  'addAuthorToCart', 'libBatchAddCart', 'autoStartDownload', 'refreshCart',
  'renderTaskTable', 'progressCell', 'updateOverallProgress', 'updateItemProgress',
  'clearTasks', 'retryFailedTasks', 'retryCartItem', 'removeCartItem',
  'runDownload', 'stopTasks', 'setTaskFilter', 'toggleTaskOrder',
  'loadReverseStatus', 'renderReverseTasks', 'renderReverseProgress', 'clearReverseTasks',
  'clearReverseFailedTasks', 'revDropFromRun', 'revSelectedRels', 'updateReverseSelCount',
  'startReverse', 'runReverse', 'resolveReverseConflict', 'revAdopt', 'revDiscard',
  'revAdoptTaskOptions', 'executeRevAdoptBatch', 'revAdoptRepaint', 'revUploadOptions',
  'revUploadRepaint', 'uploadReverseImages',
  'customSources', 'hiddenSourceSet', 'sourceOptions', 'onSourceCustom', 'openSourceManager',
  'deleteCustomSource', 'toggleHiddenSource', 'sourceLabel', 'openTagCategoryManager',
  'tagwsRefresh', 'tagwsRenderList', 'tagwsRenderSettings', 'tagwsSaveTag', 'tagwsSetStatus',
  'tagwsCreateCategory', 'tagwsDeleteCategory', 'tagwsSaveCategory', 'tagwsPickFolder',
  'tagwsConfirmAdd', 'tagwsConfirmRemove', 'tagwsApplyPreview', 'tagwsApplyRun',
  'tagwsRenderApply', 'tagwsApplyBack', 'tagwsApplySyncSelection', 'tagwsMoveUp',
  'refreshAuth', 'toggleAccountMenu', 'loadPixivActions', 'paintPixivActions',
  'toggleAutoBookmark', 'setBookmarkVisibility', 'startLogin', 'obLogin',
  'finishLoginUI', 'cancelLogin', 'doLogout', 'showBrowser', 'hideBrowser',
  'setThumbsButtonsBusy', 'ensureThumbsTaskControls', 'thumbsTaskResultText',
  'paintThumbsTask', 'refreshThumbsStatsOnly', 'startThumbsTaskPolling',
  'loadThumbsTask', 'loadThumbsStats', 'startThumbsTask', 'warmThumbs',
  'clearThumbs', 'clearThumbsOrphans',
  'loadSafemode', 'toggleSafemode', 'loadLauncher', 'paintLauncher', 'toggleLauncher', 'saveLauncher',
  'initSettingsCollapse', 'loadTunnel', 'toggleTunnel', 'saveTunnelPin', 'copyTunnelUrl',
  'loadPaths', 'readPaths', 'paintPaths', 'pickPathDir', 'clearPathDir',
  'loadWallDir', 'pickWallDir', 'clearWallDir', 'cleanTempDir', 'loadTempCleanTask',
  'startTempCleanPolling', 'paintTempCleanTask', 'loadAiText', 'runAiText', 'testAiText',
  'openOnboarding', 'obPick', 'obStepHtml', 'obRender', 'obFinish', 'obSkip', 'obNext', 'obBack',
  'handleEvent', 'activateTabByFocus', 'appendLog', 'loadVersionInfo', 'checkRuntime',
  'initPwa', 'offlineStatus', 'loadActivityStats', 'openActivityLog', 'actPush', 'actFlush',
  '_actSensitiveControl', 'showExitMask', 'quitApp', 'applyDeepLink', 'heartbeat',
  'wallRefresh', 'wallWatch', 'wallFold', 'renderWallCard', 'wallPreview', 'wallAct',
  'wallCopyLink', 'wallGuardRating', 'wallApply', 'openWallCrop', 'closeWallCrop',
  'confirmWallCrop', 'wallCheckDupes', 'wallExistingConfirm', 'openWallPicker',
  'setWallpaperAs', 'wallFullUrl', 'wallFilesLoad', 'wallMergeAfterBackground',
  'wallFilesScan', 'wallFilesPoll', 'wallScanResume', 'wallScanShowTask',
  'wallPaintScanSummary', 'wallDupesOpen', 'wallDupesScan', 'wallDupesPick',
  'wallDupesDelete', 'wallDupesTaskOptions', 'loadWallLib', 'runWallLib',
  'startWallLibPolling',
  'simPickFile', 'simFileChosen', 'simOpenModal', 'simPaintResult', 'simResultItemsHtml',
  'loadSimTask', 'startSimPolling', 'stopSimPolling', 'attachSimTask',
  'statsBars', 'renderStatsMonthly', 'renderStatsTopAuthors', 'renderStatsTags',
  'initStatsJumps', 'initStatsTagToggle', 'authorStatusTag', 'loadStatsPage',
  'setupZoom', 'openLightbox', 'openRemoteLightbox',
  'cardsToggle', 'cardsCollapsed', 'cardsSetCollapsed', 'cardPeekShow', 'cardPeekHide',
  'imgSrc', 'safeThumb', 'r18BlurCls', 'r18FlagHtml', 'maskWallThumbPixels',
  'refreshAllThumbViews', 'safemodeSettlePending', 'libThumbMissing',
  'deletedTagHtml', 'pagesBadgeHtml', 'pageIsExtra', 'pageDetailHtml', 'pageNumsTitle',
  'switchTab', 'isTabActive', 'initMobileFilterSheet', 'attachInputClear',
  'wallFilesEnter', 'wallFilesPaint', 'wallAction', 'wallLibraryEntries', 'wallGroupBatch',
  'wallTrashAll', 'wallTrashLoad', 'wallSyncSelectionUI', 'wallFilterEntries', 'wallBatchAction',
]);
const issues = [];
const owners = new Map();

function walk(node, visit, insideBind = false) {
  if (!node?.type) return;
  const inBind = insideBind || (node.type === 'FunctionDeclaration' && node.id?.name === 'bind');
  visit(node, inBind);
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) {
      for (const item of child) walk(item, visit, inBind);
    } else if (child?.type) {
      walk(child, visit, inBind);
    }
  }
}

// 解构默认值、别名和剩余参数只登记真正绑定的名字。
function bindings(pattern, record) {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier': record(pattern); break;
    case 'ObjectPattern':
      for (const p of pattern.properties) bindings(p.type === 'RestElement' ? p.argument : p.value, record);
      break;
    case 'ArrayPattern': pattern.elements.forEach(p => bindings(p, record)); break;
    case 'AssignmentPattern': bindings(pattern.left, record); break;
    case 'RestElement': bindings(pattern.argument, record); break;
  }
}

function memberName(node) {
  if (!node.computed) return node.property.name;
  return node.property.type === 'Literal' && typeof node.property.value === 'string'
    ? node.property.value : null;
}

function isGlobal(node) {
  return node.type === 'MemberExpression' && node.object.type === 'Identifier' &&
    ['window', 'globalThis', 'self'].includes(node.object.name);
}

function isWrapped(body) {
  const start = body[0]?.directive === 'use strict' ? 1 : 0;
  const expr = body[start]?.expression;
  return body.length === start + 1 && expr?.type === 'CallExpression' &&
    ['FunctionExpression', 'ArrowFunctionExpression'].includes(expr.callee.type);
}

function inspect(file, source) {
  let ast;
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest', locations: true });
  } catch (err) {
    issues.push(`${file}:${err.loc?.line} 语法错误 ${err.message}`);
    return;
  }
  if (file === 'sw.js') return; // 独立 Worker，与页面不共享全局作用域。

  const isEntry = file === 'app.js';
  const stats = { declarations: 0, api: 0, fetch: 0, bindListeners: 0 };
  const writes = new Set();
  const at = node => `${file}:${node.loc.start.line}`;
  function record(name, node, kind) {
    if (!owners.has(name)) owners.set(name, []);
    owners.get(name).push({ file, at: at(node), kind });
    if (kind !== 'write') stats.declarations++;
  }

  if (!isEntry && !isWrapped(ast.body)) issues.push(`${file} 新模块须用一个立即执行函数封装`);
  for (const stmt of ast.body) {
    if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations) bindings(d.id, id => record(id.name, id, stmt.type));
    } else if (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') {
      record(stmt.id.name, stmt.id, stmt.type);
      if (isEntry && stmt.type === 'FunctionDeclaration' &&
          PUBLIC_FUNCTIONS.has(stmt.id.name)) {
        issues.push(`${at(stmt)} 公共函数不得移回 app.js: ${stmt.id.name}`);
      }
    }
  }

  walk(ast, (node, inBind) => {
    const target = node.type === 'AssignmentExpression' ? node.left :
      node.type === 'UpdateExpression' ? node.argument : null;
    if (target && isGlobal(target)) {
      const name = memberName(target);
      if (name === null) {
        issues.push(`${at(target)} 禁止用动态键写入全局属性`);
      } else if (!writes.has(name)) {
        writes.add(name);
        record(name, target, 'write');
        if (!isEntry && !/^Vixiq[A-Z][a-zA-Z0-9]*$/.test(name)) {
          issues.push(`${at(target)} 全局属性 ${name} 应收进模块或改为 VixiqXxx 导出`);
        }
      }
    }
    if (node.type !== 'CallExpression') return;
    const callee = node.callee;
    const name = callee.type === 'MemberExpression' ? memberName(callee) : callee.name;
    if (inBind && name === 'addEventListener') stats.bindListeners++;
    if (isEntry && ['setInterval', 'setTimeout', 'addEventListener', 'requestAnimationFrame'].includes(name)) {
      issues.push(`${at(node)} 已迁出的计时器/DOM监听不得回流到 app.js: ${name}`);
    }
    if (callee.type === 'Identifier' && name === 'api') stats.api++;
    if (name === 'fetch' && (callee.type === 'Identifier' || isGlobal(callee))) {
      stats.fetch++;
      if (!isEntry) issues.push(`${at(node)} 新模块请注入请求方法，禁止直接调用 fetch`);
    }
  });

  if (!isEntry && writes.size > 1) issues.push(`${file} 只能导出一个全局对象，发现 ${[...writes].join(', ')}`);
  stats.exports = writes.size;
  for (const [key, limit] of Object.entries(LIMITS[file] || {})) {
    if (stats[key] > limit) issues.push(`${file} ${LABELS[key]}超限 ${stats[key]}/${limit}，请迁出对应功能`);
  }
}

const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
for (const [file, source] of Object.entries(input)) inspect(file, source);

// 只允许同文件单声明与其同名显式导出，不得放宽。
for (const [name, entries] of owners) {
  const declarations = entries.filter(e => e.kind !== 'write');
  const files = new Set(entries.map(e => e.file));
  if (files.size === 1 && declarations.length <= 1) continue;
  issues.push(`全局名称 ${name} 冲突，见 ${entries.map(e => e.at).join(', ')}`);
}
process.stdout.write(JSON.stringify(issues));
