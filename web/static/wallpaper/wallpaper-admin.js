(function () {
  'use strict';

  function create({
    createFilters, createSelection, createTargets, createDialogs, createCatalog,
    createGroups, createActions, createBatch, createToolbar, createTrash, toast, esc,
    initBoxSelect, $, closeLibModal, wallPaintScanSummary, wallFilesLoad, wallScanResume,
    safeThumb, fmtSize, openLightbox, api, apiErr, WF_SCAN, wallSyncScanChip, openLibModal,
    rememberModalFocus, loadTrashBadge, opModalSame, opModalSeq, runWithProgress, switchTab,
    loadLibrary, openWallCrop, wallFullUrl, $$, wallpaperDesktop, wallRefresh, libraryTrash,
  }) {
    // 壁纸文件管理：作品归属与自定义分组独立，所有图片遵循安全模式。
    const WFA = {
      groups: [], page: 1, per: 80, results: [], visible: [], loading: 0,
      works: [], workSeq: 0, busy: false, sort: 'name', order: 'asc', compact: false,
      groupSession: null, groupSeq: 0, artworkTagLost: false,
    };

    // 最新列表、当前范围和选择集只在这里创建。切页和重新扫描沿用同一份状态。
    const shared = {
      WFA, WFD: null, menuTrigger: null,
      WF_SCOPE: 'library', WF_FILTER: 'all', WF_SOURCE: 'all',
      WF_FAV_ONLY: false, WF_DUPE_ONLY: false,
      WF_SEL: new Set(), WF_LIB_SEL: new Set(),
      WF_SCOPE_STATE: {
        wall: {sel: new Set(), libSel: new Set(), page: 1, group: '', favorite: false, dupe: false, source: 'all'},
        library: {sel: new Set(), libSel: new Set(), page: 1, group: '', favorite: false, dupe: false, source: 'all'},
      },
    };

    const {
      wallLibraryEntries, wallEntryHasArtworkTag, wallFilterEntries, wallSortEntries,
      wallNextSort, wallFilterCount, wallSyncScopeUI, wallSetScope, wallToggleFavorite,
      wallToggleDupe, wallClearWorkFilter, wallClearArtworkTagFilter, wallScanShortcut,
      wallClearFilters, wallSyncFiltersUI, wallSyncSortUI, wallSetSortField, wallSetSortOrder,
      wallPaintSearchClear, wallClearSearch,
    } = createFilters({
      shared, wfCloseMenus: (...args) => wfCloseMenus(...args),
      wallFilesPaint: (...args) => wallFilesPaint(...args), toast, esc,
    });

    const {
      wallEntryKey, wallEntryById, wallEntryIndex, wallSelectedKeys, wallSelectedEntries,
      wallIsSelected, wallSelectEntry, wallUnselectEntry, wallFilesToggle, wallLibToggle,
      wallSelectionStats, wallSelectAllPlan, wallSyncSelectionUI, wallSelectAllToggle,
      wallSelectVisible, wallKeepPageSelection, wallClearSelection,
    } = createSelection({
      shared, wallLibraryEntries, esc, wfCloseMenus: (...args) => wfCloseMenus(...args),
      toast, wallFilesPaint: (...args) => wallFilesPaint(...args),
    });

    const {
      wallPost, WALL_TARGET_LIMIT, wallTargetManifest, wallPrepareEntries, wallConfirmTargets,
    } = createTargets({
      shared, api, wallSelectionStats, wallEntryKey, esc, fmtSize, closeLibModal,
      openLibModal,
    });

    const {
      wallCopyText, wallLibraryDetails, wallFilesPreview, wallModal, wallError, wallCancel,
      wallFooter, wallBindSave, wallDetails,
    } = createDialogs({
      shared, toast, wallEntryById, esc, safeThumb, openLightbox, rememberModalFocus,
      openLibModal, $, wallAction: (...args) => wallAction(...args), closeLibModal,
      wallFilesLoad, loadTrashBadge, fmtSize,
    });

    const {
      wallLibraryCard, wallLibraryPreview, wallFolderInfo, wallFilesPaint, wallGoPage,
    } = createCatalog({
      shared, esc, safeThumb, fmtSize, toast, openLightbox, wallModal, $, wallCopyText, api,
      apiErr, WF_SCAN, wallFilterEntries, wallSortEntries, wallEntryHasArtworkTag,
      wallFilterCount, wallSyncSelectionUI, wallSyncFiltersUI, wallSyncSortUI,
      wallSyncScopeUI, wallPaintSearchClear, wallSyncScanChip,
    });

    const {
      wallGroupDropIfClosed, wallGroupRetry, wallGroupCancel, wallGroupTargetsPage,
      wallGroupToggleTargets, wallGroupBatch, wallGroupOnlyFiltered, wallGroupsManage,
    } = createGroups({
      shared, opModalSame, wallEntryKey, esc, wallPrepareEntries, toast, closeLibModal,
      fmtSize, wallError, wallPost, wallFilesLoad, loadTrashBadge, wallModal, opModalSeq,
      rememberModalFocus, $, runWithProgress,
    });

    const {
      wallAction,
    } = createActions({
      shared, wallGroupDropIfClosed, wallSelectedKeys, WALL_TARGET_LIMIT, toast,
      wallEntryIndex, wallGroupBatch, closeLibModal, wallLibraryPreview, wallFilesPreview,
      switchTab, $, loadLibrary, openWallCrop, wallFullUrl, wallPrepareEntries, wallPost,
      wallSelectionStats, wallConfirmTargets, wallFilesLoad, wallModal, wallTargetManifest,
      esc, safeThumb, wallFooter, $$, wallBindSave, wallpaperDesktop, wallRefresh, api,
      wallError, wallUnselectEntry, wallEntryKey, runWithProgress,
    });

    const {
      wallBatchResetView, wallBatchView, wallBatchAction, wallBatchFavoriteSingle,
      wallQuickFavorite, wallQuickFavoriteSelected, wallBatchFavorite, wallEntryDetails,
      wallGroupView, wallGroupFiltered,
    } = createBatch({
      shared, wallSyncSelectionUI, wfPositionMenu: (...args) => wfPositionMenu(...args),
      wallGroupDropIfClosed, wallSelectedKeys,
      wfCloseMenus: (...args) => wfCloseMenus(...args), rememberModalFocus, wallAction,
      WALL_TARGET_LIMIT, toast, wallEntryIndex, wallEntryKey, wallEntryById,
      wallSelectedEntries, wallModal, esc, fmtSize, wallLibraryDetails, wallDetails,
    });

    const {
      wfCloseMenus, wfPositionMenu, wallFilesEnter,
    } = createToolbar({
      shared, wallBatchResetView, wallSyncSelectionUI, wallSelectedKeys,
      wallSyncScopeUI, wallSyncFiltersUI, wallSyncSortUI, wallPaintSearchClear, initBoxSelect,
      wallSelectEntry, wallUnselectEntry, wallEntryById, wallIsSelected, $, closeLibModal,
      wallSetScope, wallSetSortField, wallSetSortOrder, wallClearSelection,
      wallSelectAllToggle, wallFilesPaint, wallToggleFavorite, wallToggleDupe,
      wallQuickFavorite, wallQuickFavoriteSelected, wallBatchAction, wallEntryDetails,
      wallGroupView, wallBatchView, wallFilesPreview, wallLibraryPreview, wallGoPage,
      wallFilesToggle, wallLibToggle, wallPaintScanSummary, wallFilesLoad, wallScanResume,
    });

    const {
      wallTrashLoad, wallTrashAll,
    } = createTrash({
      shared, esc, safeThumb, $, api, libraryTrash, fmtSize, loadTrashBadge, wallPost,
      wallFilesLoad, openLibModal, toast, runWithProgress,
    });

    // 仅允许页面注册的操作，参数取自按钮。弹窗和工具栏共用同一组回调。
    const commands = {
      wallClearWorkFilter, wallClearArtworkTagFilter, wallClearSearch, wallClearFilters,
      wallSetScope, wallCancel, wallGroupCancel, wallGroupRetry, wallGroupOnlyFiltered,
      wallGroupToggleTargets, wallGroupTargetsPage, wallGroupFiltered, wallGroupsManage,
      wallScanShortcut, wallFolderInfo, wallClearSelection, wallAction,
      wallBatchFavoriteSingle, wallBatchFavorite, wallBatchAction, wallKeepPageSelection,
      wallSelectVisible,
    };
    function dispatchCommand(event) {
      const button = event.target.closest('[data-wf-command]');
      if (!button || button.disabled) return;
      const { wfCommand, wfArg } = button.dataset;
      if (!Object.hasOwn(commands, wfCommand)) return;
      commands[wfCommand](wfCommand === 'wallGroupTargetsPage' ? Number(wfArg) : wfArg);
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      const root = $('#tab-wallpapers');
      root.addEventListener('click', dispatchCommand);
      $('#lib-modal-body').addEventListener('click', dispatchCommand);
      root.addEventListener('error', event => {
        if (event.target.matches?.('[data-wf-image]')) event.target.style.opacity = '.15';
      }, true);
      // 离开壁纸页: 未提交的分组会话立即失效并关窗; 已提交写入保留归属, 由进度任务自行收尾。
      document.addEventListener('vixiq:tab-change', e => {
        const s = WFA.groupSession;
        if (!s || s.cancelled) return;
        const name = e && e.detail && e.detail.name;
        if (name === 'wallpapers' || s.state === 'saving') return;
        s.cancelled = true;
        WFA.groupSession = null;
        ++WFA.workSeq;
        if (opModalSame(s.modalSeq)) closeLibModal();
      });
    }

    return {
      bind, wallFilesEnter, wallFilesPaint, wallLibraryEntries, wallTrashLoad, wallTrashAll,
      hasWallList: () => !!(shared.WFD && $('#wf-result')),
      getState: () => ({ WFA, WF_SEL: shared.WF_SEL, WF_LIB_SEL: shared.WF_LIB_SEL }),
      setData: data => { shared.WFD = data; },
    };
  }

  window.VixiqWallpaperAdmin = { create };
})();
