/* Vixiq · Web 版前端逻辑 (原生 JS, 零依赖) */
'use strict';

// ============ 工具 ============
/* 旧脚本和内联处理器仍使用这些全局函数名，模块内部只维护一份状态。 */
const { $, $$ } = window.VixiqUtils;
var { esc, fmtSize, fmtTime, opById } = window.VixiqUtils;
var { api, requestJson, apiErr, opFetchJson, opWithTimeout } = window.VixiqRequest.create({
  fetchImpl: window.fetch.bind(window),
});
var {
  opRevealProgressIn, opProgressHtml, opProgressPaint, opPollJobStatus, opTrackJob,
  opSessionGet, runWithProgress, repaintOp, resumeOp, detachOp, getOpState,
} = window.VixiqProgress.create({ esc, opById, opFetchJson, opWithTimeout });
var {
  toast, openSrcModal, closeSrcModal, openLibModal, closeLibModal,
  opClaimModal, opModalMatches, opModalSeq, opModalSame, rememberModalFocus,
} = window.VixiqDialogs.create({
  $,
  onReveal: opRevealProgressIn,
  onCancel: () => libraryJpg.cancelJpgConvert(),
});
// 切页回调延迟取用各模块。进入图库全量同步，页内定时对账由 library-sync 管理。
const navigation = window.VixiqAppNavigation.create({
  $, $$,
  onTabChange: name => onlineSearch.onTabChange(name),
  actPush: (...args) => actPush(...args),
  onEnter: {
    library: () => { libSync(); loadStats(); loadLibrary(); loadLibFacets(); loadTrashBadge(); },
    trash: () => loadTrash(),
    authors: () => loadAuthors(),
    wallpapers: () => { wallpaperAdmin.wallFilesEnter(); wallWatch(); },
    stats: () => loadStatsPage(),
    reverse: () => loadReverseStatus(),
    tasks: () => refreshCart(),
    settings: () => {
      loadThumbsStats(); loadOperations(); paintSelfCheckCard(); loadActivityStats();
      loadPixivActions(); loadLauncher(); loadWallDir(); loadWallLib();
      loadAiText(); loadPaths(); loadTunnel(); loadIngestFormat();
    },
  },
});
const { switchTab, isTabActive, attachInputClear } = navigation;
window.switchTab = switchTab;
const cardDensity = window.VixiqCardDensity.create({ $ });
const {
  libThumbMissing, deletedTagHtml, pagesBadgeHtml, pageIsExtra, pageDetailHtml, pageNumsTitle,
} = window.VixiqImageUtils.create({ esc });

// 在运行时读取壁纸管理模块中的当前列表和分级。
const mediaSafety = window.VixiqMediaSafety.create({
  $, isTabActive,
  loadLibrary: opts => loadLibrary(opts), loadTrash: () => loadTrash(),
  redrawSearch: () => onlineSearch.redrawSearch(), loadReverseStatus: () => loadReverseStatus(),
  hasWallList: () => wallpaperAdmin.hasWallList(),
  wallFilesPaint: () => wallpaperAdmin.wallFilesPaint(), wallFilesLoad: () => wallpaperManager.wallFilesLoad(),
  getDesktop: () => wallpaperDesktop,
});
const { getSafemode, R18_MASK_SVG, imgSrc, safeThumb, r18BlurCls, r18FlagHtml } = mediaSafety;
const downloadStatus = window.VixiqDownloadStatus.create({ esc, api });
const { canRedownload, cartActionHtml, decorateCartButtons } = downloadStatus;
const downloadProgress = window.VixiqDownloadProgress.create({
  $, esc, refreshCart: () => downloadTasks.refreshCart(),
});
const { updateOverallProgress, updateItemProgress } = downloadProgress;
const downloadTasks = window.VixiqDownloadTasks.create({
  $, $$, esc, api, apiErr, toast, fmtTime, imgSrc, progress: downloadProgress, decorateCartButtons,
});
const { refreshCart } = downloadTasks;

// ============ 图库 ============
const sourceSites = window.VixiqSourceSites.create({
  $, esc, openSrcModal, closeSrcModal, getFacetData: () => facetData,
  loadLibFacets: () => loadLibFacets(), rebuildSourceFilters: () => rebuildSourceFilters(),
});
const { sourceLabel, SOURCE_LABELS, SITE_BADGE, customSources, hiddenSourceSet, sourceOptions, onSourceCustom } = sourceSites;
const libraryView = window.VixiqLibraryView.create({
  $, $$, api, toast, esc, esq: esc, sourceLabel, hiddenSourceSet, customSources, switchTab,
  attachInputClear, decorateCartButtons,
  clearSelection: () => librarySelection.clear(),
  loadLibrary: opts => libraryCatalog.loadLibrary(opts),
  getPageInfo: () => libraryCatalog.getPageInfo(),
  renderLibraryInner: items => libraryCatalog.renderLibraryInner(items),
});
const { facetData, loadLibFacets, rebuildSourceFilters, statsJumpToLibrary } = libraryView;
var { libFilterByAuthor, libFilterByAuthors, libFocusArtwork, libOnlyThisWork } = libraryView;

const statistics = window.VixiqStatistics.create({
  $, esc, api, fmtSize, SOURCE_LABELS, statsJumpToLibrary,
});
const { authorStatusTag, loadStatsPage } = statistics;

const librarySelection = window.VixiqLibrarySelection.create({
  $, $$, esc, fmtSize, canRedownload, sourceLabel, openLibModal, closeLibModal,
  getDataView: () => libraryView.getState().libDataView,
  libOnlyThisWork, openLightbox: (...args) => window.openLightbox(...args),
});
const { libSelectionContext, libSelectedDownloads, syncLibSelUI, closeLibRedownload } = librarySelection;
var { initBoxSelect } = librarySelection;
const shoppingCart = window.VixiqShoppingCart.create({
  $, api, apiErr, toast, runWithProgress, librarySelection, libSelectionContext, canRedownload,
  syncLibSelUI, setLastAction: (...args) => smartRefresh.setLastAction(...args), closeLibRedownload,
  autoStartDownload: downloadTasks.autoStartDownload, markQueued: downloadStatus.markQueued,
});

const libraryCatalog = window.VixiqLibraryCatalog.create({
  $, api, toast, fmtSize,
  getState: () => ({ ...libraryView.getState(), safemode: getSafemode() }),
  renderWorksList: (...args) => renderWorksList(...args), renderWorksGrid: (...args) => renderWorksGrid(...args),
  renderImageList: items => renderImageList(items), renderImageGrid: items => renderImageGrid(items),
  decorateCartButtons, syncLibSelUI,
});
var { loadLibrary, loadStats } = libraryCatalog;
const libraryEdit = window.VixiqLibraryEdit.create({
  $, $$, api, apiErr, esc, toast, facetData, loadLibFacets, loadLibrary, loadStats,
  openLibModal, closeLibModal, openSrcModal, closeSrcModal, setLastAction: (...args) => smartRefresh.setLastAction(...args), opModalSeq, opModalSame,
  sourceOptions, onSourceCustom, repairOneWork: id => libraryRepair.repairOneWork(id),
});
const { openLibEdit, openLibTags, makeEditAuthorCombo } = libraryEdit;
const libraryTrash = window.VixiqLibraryTrash.create({
  $, $$, api, apiErr, esc, toast, safeThumb, loadLibrary, loadStats, loadLibFacets,
  runWithProgress, opProgressHtml, opProgressPaint, opRevealProgressIn,
  wallTrashLoad: () => wallpaperAdmin.wallTrashLoad(), wallTrashAll: action => wallpaperAdmin.wallTrashAll(action),
});
const { loadTrash, loadTrashBadge } = libraryTrash;
const libraryPages = window.VixiqLibraryPages.create({
  $, $$, api, apiErr, esc, esq: esc, toast, libraryView, librarySelection, libSelectionContext,
  loadLibrary, loadStats, loadLibFacets, loadTrashBadge, openLibModal, closeLibModal,
  opModalSeq, opModalSame, runWithProgress,
});
const { libDeleteOne, libDeletePage, parsePageKey } = libraryPages;
const libraryBatch = window.VixiqLibraryBatch.create({
  $, $$, api, apiErr, esc, toast, libraryView, librarySelection, parsePageKey,
  facetData, loadLibFacets, loadLibrary, loadStats, sourceOptions, onSourceCustom,
  makeEditAuthorCombo, resolveAuthorInput: libraryEdit.resolveAuthorInput,
  askAuthorConflict: libraryEdit.askAuthorConflict, openLibModal, closeLibModal,
  opModalSeq, opModalSame, runWithProgress,
});

const librarySync = window.VixiqLibrarySync.create({
  $, api, apiErr, toast, esc, loadLibrary, loadStats, loadLibFacets,
  getCheckRunning: () => libraryCheck.getCheckRunning(), getLastCheckReport: () => libraryCheck.getLastCheckReport(),
  getCheckStatus: () => libraryCheck.getCheckStatus(), checkStepTitle: step => libraryCheck.checkStepTitle(step),
  runRefreshJob: (...args) => refreshJobs.runRefreshJob(...args), startLibraryCheck: () => libraryCheck.startLibraryCheck(), libFocusArtwork, openLibModal, closeLibModal,
  openCheckReport: () => libraryCheck.openCheckReport(),
  showSelfCheckReport: () => libraryCheck.showSelfCheckReport(),
  openNormalizePreview: () => libraryNormalize.openNormalizePreview(),
  openMissingCleanup: () => libraryMissing.openMissingCleanup(),
  openTidyPreview: () => libraryTidy.openTidyPreview(),
});
const { libSync, checkStatusInfo, checkStatusLineHtml, paintLibHealth,
  CHECK_STATE_TEXT, HEALTH_OK_SHOW_MS, openFolder } = librarySync;
const libraryNormalize = window.VixiqLibraryNormalize.create({
  $, api, toast, esc, fmtSize, opProgressHtml, opProgressPaint, opTrackJob, opModalMatches,
  openLibModal, opClaimModal, opModalSeq, opModalSame, libSync, loadLibrary, loadStats,
  loadLibFacets, closeLibModal, getSyncResult: librarySync.getSyncResult,
});
const { loadIngestFormat } = libraryNormalize;
const libraryImport = window.VixiqLibraryImport.create({
  $, api, toast, esc, openLibModal, closeLibModal, opClaimModal, opModalMatches,
  opProgressPaint, opProgressHtml, opPollJobStatus, opTrackJob, opModalSeq, opModalSame,
  libSync, loadLibrary, loadStats, loadLibFacets, getIngestAutoPng: libraryNormalize.getIngestAutoPng,
});
const libraryMissing = window.VixiqLibraryMissing.create({
  $, $$, api, apiErr, opProgressHtml, opRevealProgressIn, opProgressPaint, openLibModal,
  opClaimModal, esc, librarySelection, libSync, loadLibrary, loadStats, loadLibFacets,
  opFetchJson, toast, closeLibModal,
});
const libraryCheck = window.VixiqLibraryCheck.create({
  $, esc, api, apiErr, paintLibHealth, loadLibrary, loadStats, loadLibFacets, setLastAction: (...args) => smartRefresh.setLastAction(...args),
  checkStatusLineHtml, toast, openLibModal, closeLibModal, checkStatusInfo, CHECK_STATE_TEXT,
  facetData, openSrcModal, makeEditAuthorCombo, closeSrcModal,
  sourceSearch: id => librarySources.sourceSearch(id), libSync, switchTab, libFocusArtwork,
  chkRepairGroup: type => libraryRepair.chkRepairGroup(type), opModalSeq, opModalSame,
});
const { loadLastSelfCheck, loadCheckReport, loadInterruptedTasks, paintSelfCheckCard } = libraryCheck;
const libraryRepair = window.VixiqLibraryRepair.create({
  $, toast, api, apiErr, runWithProgress, refreshCart, setLastAction: (...args) => smartRefresh.setLastAction(...args), libSelectedDownloads,
  librarySelection, syncLibSelUI, closeLibRedownload, getCheckItems: libraryCheck.getCheckItems,
});
const libraryClaims = window.VixiqLibraryClaims.create({
  api, apiErr, toast, closeLibModal, loadLibrary, esc, loadStats, loadLibFacets,
  openTidyPreview: () => libraryTidy.openTidyPreview(), openLibModal, opModalSeq, opModalSame,
});

const libraryTidy = window.VixiqLibraryTidy.create({
  $, api, apiErr, toast, esc, esq: esc, libSync, chkRun: libraryCheck.chkRun, openLibModal, closeLibModal,
  opProgressHtml, opClaimModal, opProgressPaint, opModalSeq, opModalSame, claimSectionHtml: libraryClaims.claimSectionHtml,
  loadLibrary, loadLibFacets, loadStats, opPollJobStatus, opTrackJob, opModalMatches,
});
const { openTidyPreview, _refreshTidyHint } = libraryTidy;
const libraryJpg = window.VixiqLibraryJpg.create({
  $, api, esc, fmtSize, opProgressPaint, opProgressHtml, openLibModal, closeLibModal,
  toast, librarySelection, loadLibrary, loadStats, loadLibFacets,
});
const { cancelJpgConvert, openJpgConvert, retryJpgRecycle } = libraryJpg;
const authorFollow = window.VixiqAuthorFollow.create({
  api, esc, toast, runWithProgress,
  authorsSelectedIds: () => authorManagement.authorsSelectedIds(),
  selectFailed: ids => authorManagement.selectFailed(ids),
});
const { authorsOnAccountChanged, hydrateFollowButtons } = authorFollow;
const authorReconcile = window.VixiqAuthorReconcile.create({
  $, api, apiErr, esc, imgSrc, sourceLabel, toast, openLibModal, closeLibModal, openSrcModal, closeSrcModal,
  setLastAction: (...args) => smartRefresh.setLastAction(...args), loadLibrary, loadStats, loadLibFacets,
  loadAuthors: opts => authorManagement.loadAuthors(opts),
});
const authorDetail = window.VixiqAuthorDetail.create({
  $, $$, api, apiErr, toast, esc, sourceLabel, openLibModal, closeLibModal, opModalSeq,
  authorStatusTag, authorFollowHtml: authorFollow.authorFollowHtml,
  loadAuthors: opts => authorManagement.loadAuthors(opts), loadLibFacets, loadLibrary,
  setLastAction: (...args) => smartRefresh.setLastAction(...args), libFilterByAuthor,
  openReconcile: authorReconcile.openReconcile,
});
const authorManagement = window.VixiqAuthorManagement.create({
  $, $$, api, apiErr, esc, toast, runWithProgress, sourceLabel, authorStatusTag,
  openLibModal, closeLibModal, libFilterByAuthor, libFilterByAuthors, loadLibFacets, loadLibrary,
  attachInputClear, authorHomeUrl: authorDetail.authorHomeUrl, showAuthorDetail: authorDetail.showAuthorDetail,
  editAuthor: authorDetail.editAuthor, refreshAuthor: authorDetail.refreshAuthor,
  bindAuthorPixiv: authorDetail.bindAuthorPixiv, openReconcile: authorReconcile.openReconcile,
  authorFollowHtml: authorFollow.authorFollowHtml, hydrateAuthorFollowStates: authorFollow.hydrateAuthorFollowStates,
  authorsBatchFollow: authorFollow.authorsBatchFollow, authorsRefreshAllFollow: authorFollow.authorsRefreshAllFollow,
});
const { loadAuthors } = authorManagement;
const searchThumbs = window.VixiqSearchThumbs.create({
  getSafemode, R18_MASK_SVG, imgSrc, isTabActive,
});
const { netThumbSrc, netThumbEagerCount, netThumbAttach, netThumbReset,
  getNetEpoch, NET_THUMB_PLACEHOLDER, netThumbError } = searchThumbs;
const onlineSearch = window.VixiqOnlineSearch.create({
  $, $$, api, esc, toast, isTabActive, switchTab, attachInputClear, netThumbReset,
  authorWorks: { clearBack: () => authorWorks.clearBack() },
  feed: {
    loadFeed: () => searchFeed.loadFeed(), hideFeed: () => searchFeed.hideFeed(),
    repaint: () => searchFeed.repaint(), visible: () => searchFeed.visible(),
  },
  renderSearch: (box, res) => searchResults.renderSearch(box, res),
});
const { getScope, setScope, getCached, getHideAi, splitAiWorks, aiHiddenHint, doSearch } = onlineSearch;
const authorWorks = window.VixiqAuthorWorks.create({
  $, $$, esc, imgSrc, getCached, getScope, setScope,
  switchTab, doSearch, addAuthorToCart: shoppingCart.addAuthorToCart,
  toggleFollowAuthor: authorFollow.toggleFollowAuthor, authorStatusTag, libFilterByAuthor, splitAiWorks,
  aiHiddenHint, renderWorksGrid: (...args) => renderWorksGrid(...args),
});
const { renderAuthorCard, authorCellHtml, jumpAuthor } = authorWorks;

const backupCenter = window.VixiqBackupCenter.create({
  $, esc, api, fmtSize, openLibModal, closeLibModal, toast, loadStats, loadLibrary,
  loadLibFacets, safeThumb, getSafemode,
});
const operationLog = window.VixiqOperationLog.create({ $, $$, api, esc, toast, libFocusArtwork });
const { loadOperations } = operationLog;
const refreshJobs = window.VixiqRefreshJobs.create({
  $, api, apiErr, librarySync, _refreshTidyHint, loadStats, loadTrashBadge,
  isTabActive, loadLibrary, loadLibFacets, loadAuthors, loadTrash,
  flushPending: () => smartRefresh.flushPending(),
  paintSmartRefresh: () => smartRefresh.paintSmartRefresh(),
});
const pixivAccount = window.VixiqPixivAccount.create({
  $, api, esc, toast, switchTab, authorsOnAccountChanged,
  startLogin: () => loginAuth.startLogin(), doLogout: () => loginAuth.doLogout(),
});
const { refreshAuth, loadPixivActions } = pixivAccount;
const systemSettings = window.VixiqSystemSettings.create({
  $, $$, api, toast, getSafemode, setSafemode: mediaSafety.setSafemode,
  refreshAllThumbViews: mediaSafety.refreshAllThumbViews,
});
const { loadSafemode, loadLauncher } = systemSettings;
const remoteAccess = window.VixiqRemoteAccess.create({ $, api, opFetchJson, toast });
const { loadTunnel } = remoteAccess;
const storagePaths = window.VixiqStoragePaths.create({
  $, api, toast, loadTempCleanTask: () => tempCleanup.loadTempCleanTask(),
});
const { loadPaths, loadWallDir } = storagePaths;
const tempCleanup = window.VixiqTempCleanup.create({
  $, api, esc, toast, opFetchJson, opProgressHtml, opRevealProgressIn, opProgressPaint,
  readPaths: storagePaths.readPaths,
});
const aiSettings = window.VixiqAiSettings.create({ $, api, toast, runWithProgress });
const { loadAiText } = aiSettings;
const onboarding = window.VixiqOnboarding.create({
  $, api, esc, toast, switchTab, refreshAuth, loadLauncher, saveLauncher: systemSettings.saveLauncher,
  readPaths: storagePaths.readPaths, applyPaths: storagePaths.applyPaths,
});
const loginAuth = window.VixiqLoginAuth.create({
  $, api, opFetchJson, toast, refreshAuth, loadPixivActions,
  invalidateAccount: pixivAccount.invalidateAccount,
  updateOnboarding: onboarding.updateAccount,
});
const thumbCache = window.VixiqThumbCache.create({
  $, api, opFetchJson, esc, toast, opProgressHtml, opProgressPaint, opRevealProgressIn,
});
const { loadThumbsStats } = thumbCache;

const activityLog = window.VixiqActivityLog.create({
  $, api, esc, openLibModal, opModalSeq, opModalSame,
});
const { actPush, loadActivityStats } = activityLog;
const offlineCache = window.VixiqOfflineCache.create({});
const runtimeDiagnostics = window.VixiqRuntimeDiagnostics.create({
  $, esc, opFetchJson, offlineStatus: offlineCache.offlineStatus,
});
const appEvents = window.VixiqAppEvents.create({
  updateOverallProgress, updateItemProgress, appendLog: runtimeDiagnostics.appendLog,
  onDirty: event => smartRefresh.onDirty(event), showExitMask: () => appLifecycle.showExitMask(),
});
const smartRefresh = window.VixiqSmartRefresh.create({
  $, loadLibrary, loadAuthors, loadLibFacets, loadStats, refreshCart, loadCheckReport,
  loadReverseStatus: () => reverseSearch.loadReverseStatus(), isTabActive, decorateCartButtons, loadSafemode, loadIngestFormat,
  refreshAuth, loadThumbsStats, refreshBackups: backupCenter.refreshBackups, loadOperations,
  opFetchJson, handleEvent: appEvents.handleEvent, loadTrashBadge, loadTrash, loadStatsPage, toast,
  createEvents: window.VixiqEvents.create, jobsManager: refreshJobs, runRefreshJob: refreshJobs.runRefreshJob,
});
const { setLastAction, eventUpdates } = smartRefresh;
const appLifecycle = window.VixiqAppLifecycle.create({
  $, api, opFetchJson, toast, switchTab, libOnlyThisWork, eventUpdates,
  stopBlink: appEvents.stopBlink, flush: activityLog.flush,
});


const wallpaperDesktop = window.VixiqWallpaperDesktop.create({
  $, api, apiErr, toast, esc, fmtSize, safeThumb, R18_MASK_SVG, libOnlyThisWork,
  getSafemode, isPending: mediaSafety.isPending, isTabActive,
  openLightbox: (...args) => window.openLightbox(...args),
});
const { wallWatch, wallRefresh } = wallpaperDesktop;
const wallpaperCrop = window.VixiqWallpaperCrop.create({
  $, $$, api, esc, toast, safeThumb, wallRefresh, isTabActive,
});
const { openWallPicker, openWallCrop, setWallpaperAs, wallFullUrl } = wallpaperCrop;
const wallpaperLibrary = window.VixiqWallpaperLibrary.create({
  $, api, toast, opProgressHtml, opRevealProgressIn, opProgressPaint,
});
const { loadWallLib } = wallpaperLibrary;
const wallpaperDuplicates = window.VixiqWallpaperDuplicates.create({
  $, $$, api, apiErr, opFetchJson, toast, esc, fmtSize, opProgressHtml, opProgressPaint,
  getOpState, repaintOp, resumeOp, detachOp, openLibModal, opClaimModal, closeLibModal, runWithProgress,
});
const managementToolbar = window.VixiqManagementToolbar.create({ createState: window.VixiqManagementDrawerState.create });
const wallpaperScan = window.VixiqWallpaperScan.create({
  $, api, opFetchJson, esc, toast, opProgressHtml, opRevealProgressIn, opProgressPaint,
  managementMenuExpand: () => managementToolbar.managementMenuExpand(),
  HEALTH_OK_SHOW_MS, wallMergeAfterBackground: () => wallpaperManager.wallMergeAfterBackground(),
  wallFilesLoad: () => wallpaperManager.wallFilesLoad(),
});
const { WF_SCAN } = wallpaperScan;
const wallpaperManager = window.VixiqWallpaperManager.create({
  $, api, esc, toast, opFetchJson, getSafemode,
  getState: () => wallpaperAdmin.getState(), setData: data => wallpaperAdmin.setData(data),
  wallLibraryEntries: data => wallpaperAdmin.wallLibraryEntries(data), wallFilesPaint: () => wallpaperAdmin.wallFilesPaint(),
  safemodeSettlePending: mediaSafety.safemodeSettlePending, WF_SCAN, wallFilesPoll: wallpaperScan.wallFilesPoll,
});

const workCards = window.VixiqWorkCards.create({
  esc, fmtSize, r18BlurCls, imgSrc, r18FlagHtml, deletedTagHtml, sourceLabel, authorCellHtml,
  pagesBadgeHtml, pageNumsTitle, pageDetailHtml, cartActionHtml, canRedownload,
  isSelected: librarySelection.has, getOnlyAid: () => libraryView.getState().libOnlyAid,
  netThumbEagerCount, netThumbSrc, getNetEpoch, NET_THUMB_PLACEHOLDER,
  netThumbError, libThumbMissing,
  actions: {
    libOnlyThisWork, openLibEdit, openLibTags, openWallPicker, libDeleteOne, jumpAuthor, setWallpaperAs,
    libDeletePage,
    sourceSearch: id => librarySources.sourceSearch(id),
    openFolder,
    addArtworkToCart: shoppingCart.addArtworkToCart,
  },
});
const { renderWorksGrid, renderWorksList, renderImageGrid, renderImageList } = workCards;
const searchFeed = window.VixiqSearchFeed.create({
  $, $$, api, esc, getHideAi, splitAiWorks, aiHiddenHint, renderWorksGrid, netThumbReset, netThumbAttach,
});
const searchResults = window.VixiqSearchResults.create({
  $, getCached, getHideAi, doSearch, netThumbReset, netThumbAttach, netThumbSrc,
  esc, renderAuthorCard, aiHiddenHint, r18BlurCls, r18FlagHtml, cartActionHtml, authorWorks,
  splitAiWorks, renderWorksGrid, decorateCartButtons, hydrateFollowButtons,
  openRemoteLightbox: card => window.openRemoteLightbox(card),
});
const reverseTasks = window.VixiqReverseTasks.create({
  $, $$, esc, safeThumb, SITE_BADGE, toast,
  getGalleryAid: () => librarySources.getGalleryAid(),
  resetGallerySearch: () => librarySources.resetGallerySearch(),
  loadReverseStatus: () => reverseSearch.loadReverseStatus(),
});
const { renderReverseTasks } = reverseTasks;
const reverseUpload = window.VixiqReverseUpload.create({
  $, fmtSize, esc, repaintOp, toast, runWithProgress,
  loadReverseStatus: () => reverseSearch.loadReverseStatus(),
});
const reverseAdopt = window.VixiqReverseAdopt.create({
  $, api, esc, opFetchJson, revDropFromRun: reverseTasks.revDropFromRun, toast,
  loadReverseStatus: () => reverseSearch.loadReverseStatus(),
  loadLibrary, loadStats, loadLibFacets, loadTrashBadge, runWithProgress, repaintOp,
  getOpState, opSessionGet, resumeOp, revSelectedRels: () => reverseSearch.revSelectedRels(),
});
const reverseSearch = window.VixiqReverseSearch.create({
  $, api, esc, safeThumb, toast, getOpState, runWithProgress, opFetchJson,
  renderReverseTasks, renderReverseProgress: reverseTasks.renderReverseProgress,
  beginRun: reverseTasks.beginRun, clearReverseTasks: reverseTasks.clearReverseTasks,
  revAdopt: reverseAdopt.revAdopt, revDiscard: reverseAdopt.revDiscard,
  revAdoptRepaint: reverseAdopt.revAdoptRepaint, revUploadRepaint: reverseUpload.revUploadRepaint,
});
const { loadReverseStatus } = reverseSearch;

const librarySources = window.VixiqLibrarySources.create({
  $, api, apiErr, esc, toast, openLibModal, closeLibModal, opModalSeq, opModalSame,
  switchTab, runWithProgress, getOpState, renderReverseTasks, loadReverseStatus, SITE_BADGE,
  loadLibrary, libSelectionContext, librarySelection, claimPixiv: libraryClaims.claimPixiv,
});

const tagManager = window.VixiqTagManager.create({
  $, esc, api, openLibModal, createApply: window.VixiqTagApply.create, fmtSize, opProgressHtml,
  runWithProgress, opFetchJson, loadLibrary, loadStats,
});

const librarySimilar = window.VixiqLibrarySimilar.create({
  $, esc, safeThumb, requestJson, opFetchJson, opProgressHtml, opProgressPaint,
  opRevealProgressIn, openLibModal, closeLibModal, opClaimModal, switchTab, loadLibrary,
});
const { setupZoom } = window.VixiqLightboxZoom.create();
const { openLightbox } = window.VixiqLightboxLocal.create({
  setupZoom, getSafemode, R18_MASK_SVG, fmtSize, pageIsExtra, esc, api, toast,
  libraryJpg, cancelJpgConvert, openJpgConvert, retryJpgRecycle, closeLibModal,
  openWallCrop, wallFullUrl,
});
const { openRemoteLightbox } = window.VixiqLightboxRemote.create({
  setupZoom, getSafemode, R18_MASK_SVG, esc, imgSrc, shoppingCart, toast, api,
});
// 保留壁纸管理等经典脚本使用的大图入口。
window.openLightbox = openLightbox;
window.openRemoteLightbox = openRemoteLightbox;

const wallpaperAdmin = window.VixiqWallpaperAdmin.create({
  createFilters: window.VixiqWallpaperFilters.create,
  createSelection: window.VixiqWallpaperSelection.create,
  createTargets: window.VixiqWallpaperTargets.create,
  createDialogs: window.VixiqWallpaperDialogs.create,
  createCatalog: window.VixiqWallpaperCatalog.create,
  createGroups: window.VixiqWallpaperGroups.create,
  createActions: window.VixiqWallpaperActions.create,
  createBatch: window.VixiqWallpaperBatch.create,
  createToolbar: window.VixiqWallpaperToolbar.create,
  createTrash: window.VixiqWallpaperTrash.create,
  toast, esc, initBoxSelect, $, closeLibModal, safeThumb, fmtSize, openLightbox, api,
  apiErr, WF_SCAN, openLibModal, rememberModalFocus, loadTrashBadge, opModalSame,
  opModalSeq, runWithProgress, switchTab, loadLibrary, openWallCrop, wallFullUrl, $$,
  wallpaperDesktop, wallRefresh, libraryTrash,
  wallPaintScanSummary: wallpaperScan.wallPaintScanSummary,
  wallScanResume: wallpaperScan.wallScanResume,
  wallSyncScanChip: wallpaperScan.wallSyncScanChip,
  wallFilesLoad: wallpaperManager.wallFilesLoad,
});

function bind() {
  onlineSearch.bind();
  searchFeed.bind();
  searchResults.bind();
  navigation.bind();
  cardDensity.bind();
  pixivAccount.bind();
  loginAuth.bind();
  thumbCache.bind();
  downloadTasks.bind();
  shoppingCart.bind();

  librarySimilar.bind();
  librarySync.bind();
  libraryImport.bind();
  libraryNormalize.bind();
  libraryJpg.bind();
  libraryMissing.bind();
  libraryTidy.bind();
  libraryView.bind();
  librarySelection.bind();
  workCards.bind();
  libraryCheck.bind();
  reverseTasks.bind();
  reverseUpload.bind();
  reverseAdopt.bind();
  reverseSearch.bind();
  librarySources.bind();
  libraryClaims.bind();
  wallpaperAdmin.bind();
  wallpaperDesktop.bind();
  wallpaperCrop.bind();
  wallpaperScan.bind();
  wallpaperDuplicates.bind();
  wallpaperLibrary.bind();
  authorFollow.bind();
  authorReconcile.bind();
  authorDetail.bind();
  authorManagement.bind();
  authorWorks.bind();
  backupCenter.bind();
  operationLog.bind();
  refreshJobs.bind();
  smartRefresh.bind();
  libraryRepair.bind();
  sourceSites.bind();
  tagManager.bind();
  systemSettings.bind();
  remoteAccess.bind();
  storagePaths.bind();
  tempCleanup.bind();
  aiSettings.bind();
  onboarding.bind();
  statistics.bind();
  offlineCache.initPwa();
  runtimeDiagnostics.bind();
  appLifecycle.bind();
  activityLog.bind();
  libraryEdit.bind();
  libraryBatch.bind();
  libraryPages.bind();
  libraryTrash.bind();
  managementToolbar.bind();
}

bind();
// 🧭 全新环境: 自动弹出首次使用引导 (后端判定, 完成过就不再出现)。
// 放在其他数据请求**之前**发起: 首屏并发接口会建空库, 晚问容易被误判成老用户。
onboarding.checkFirstRun();
refreshAuth();
refreshCart();
loadStats();
loadReverseStatus();
// 安全模式状态 (R18 打码), 影响图库/搜索渲染。链一个推荐区加载: 得等打码状态到位
// 再画推荐, 否则那批卡的 R18 打码用的是过期状态 (2026-09-20 加推荐区时接上的)。
loadSafemode().then(() => searchFeed.start());
loadIngestFormat();   // 入库时自动转为 PNG (默认关闭), 导入确认文案据此显示
loadLastSelfCheck();   // 载入上次体检报告: 页面刷新/服务重启后仍能点「📋 查看详情」看明细
loadInterruptedTasks();  // 上次被拦腰砍断的任务 → 提示是否从断点继续
runtimeDiagnostics.loadVersionInfo();
appLifecycle.start();

loadTrashBadge();   // 🗑️ 回收站角标: 启动时先显示已有数量 (删/恢复后各自会再更新)
