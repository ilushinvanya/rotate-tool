/**
 * Element Transform Tool — content script
 *
 * Два режима:
 *  - «selecting» — crosshair, подсветка под мышью, клик выбирает элемент
 *  - «editing»   — обычный курсор, страница интерактивна, оверлей + компас
 */
(function () {
  'use strict';

  // ── Guard ───────────────────────────────────────────────────────────────
  if (window.__elementTransformTool__) return;
  window.__elementTransformTool__ = true;

  // ── Константы ────────────────────────────────────────────────────────────
  const DEBUG          = false;        // true — overlay и компас всегда видны
  const COMPASS_R      = 80;         // радиус большого круга компаса (px), диаметр = 100
  const KNOB_R         = 15;          // радиус кружка-стрелки (px)
  const ORBIT_R        = COMPASS_R;  // центр кружка точно на бортике
  const SCALE_SENS     = 0.006;       // чувствительность масштаба: px → scale units

  // ── Состояние ───────────────────────────────────────────────────────────
  let isActive    = false;
  let isSelecting = false;

  let selectedEl          = null;
  let origTransform       = '';
  let origTransformOrigin = '';
  let origZIndex          = '';
  let origPosition        = '';
  let rotation = 0;
  let scale    = 1;

  let hoverHighlight  = null;
  let hoveredEl       = null;
  let iframeOverlays  = [];

  let lastMouseX = -1;
  let lastMouseY = -1;

  let overlay = null;  // рамка с угловыми маркерами
  let compass = null;  // круговой виджет в центре элемента
  let compassKnobEl = null;
  let scaleBtnEl    = null;

  // Кэшированный центр выбранного элемента (viewport)
  let cachedCenter = { x: 0, y: 0 };

  // Состояние drag (общее)
  let dragging       = false;
  let dragHandle     = null; // 'rotate'|'nw'|'ne'|'se'|'sw'|'compassRotate'|'compassScale'
  let elCenter       = { x: 0, y: 0 };
  let dragStartAngle = 0;
  let dragStartRot   = 0;
  let dragStartScale = 1;
  let dragStartDist  = 0;
  let dragScaleStartX  = 0;  // для compassScale — начальная X мыши
  let compassOffsetX   = 0;  // текущее смещение компаса по X во время drag масштаба

  // ── Сообщения от popup ──────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if      (msg.action === 'activate')   { activate();   respond({ success: true }); }
    else if (msg.action === 'deactivate') { deactivate(); respond({ success: true }); }
    else if (msg.action === 'reselect')   { reselect();   respond({ success: true }); }
    else if (msg.action === 'getState')   {
      respond({ isActive, hasSelection: selectedEl !== null });
    }
    return true;
  });

  // ── Жизненный цикл ──────────────────────────────────────────────────────

  // ── Хоткей Alt+Shift+E — «Выбрать другой элемент» ──────────────────────
  document.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyE' && !e.ctrlKey && !e.metaKey) {
      if (isActive && selectedEl) {
        e.preventDefault();
        reselect();
      }
    }
  }, true);

  function trackMouse(e) {
    lastMouseX = e.clientX;
    lastMouseY = e.clientY;
  }

  function getAppendTarget() {
    return document.fullscreenElement || document.body;
  }

  function onFullscreenChange() {
    if (!isActive) return;
    const target = getAppendTarget();
    if (hoverHighlight && hoverHighlight.parentNode !== target) target.appendChild(hoverHighlight);
    if (overlay       && overlay.parentNode       !== target) target.appendChild(overlay);
    if (compass       && compass.parentNode       !== target) target.appendChild(compass);
    positionOverlay();
    positionCompass();
  }

  function activate() {
    if (isActive) return;
    isActive = true;
    document.addEventListener('mousemove', trackMouse, true);
    document.addEventListener('fullscreenchange', onFullscreenChange, false);
    window.addEventListener('scroll', onScrollResize, true);
    window.addEventListener('resize', onScrollResize, false);
    enterSelectingMode();
  }

  function deactivate() {
    if (!isActive) return;
    isActive = false;
    if (isSelecting) exitSelectingMode();
    if (dragging)    endDrag();
    resetElement();
    destroyOverlay();
    destroyCompass();
    document.removeEventListener('mousemove', trackMouse, true);
    document.removeEventListener('fullscreenchange', onFullscreenChange, false);
    window.removeEventListener('scroll', onScrollResize, true);
    window.removeEventListener('resize', onScrollResize, false);
  }

  function reselect() {
    if (!isActive) return;
    if (dragging) endDrag();
    resetElement();
    destroyOverlay();
    destroyCompass();
    document.removeEventListener('mousemove', onEditMouseMove, false);
    enterSelectingMode();
  }

  function onScrollResize() {
    positionOverlay();
    positionCompass();
  }

  // ── Режим выбора ────────────────────────────────────────────────────────

  function enterSelectingMode() {
    isSelecting = true;
    document.documentElement.style.cursor = 'crosshair';
    document.addEventListener('mousedown', onSelectMouseDown, true);
    document.addEventListener('mouseover', onSelectHover, true);
    createHighlight();
    createIframeOverlays();
    // Подсветить элемент, над которым уже находится курсор
    if (lastMouseX >= 0 && lastMouseY >= 0) {
      const el = document.elementFromPoint(lastMouseX, lastMouseY);
      if (el && el !== document.body && el !== document.documentElement && !(el.dataset && el.dataset.etool)) {
        hoveredEl = el;
        const rect = el.getBoundingClientRect();
        hoverHighlight.style.left    = rect.left   + 'px';
        hoverHighlight.style.top     = rect.top    + 'px';
        hoverHighlight.style.width   = rect.width  + 'px';
        hoverHighlight.style.height  = rect.height + 'px';
        hoverHighlight.style.display = 'block';
      }
    }
  }

  function exitSelectingMode() {
    isSelecting = false;
    document.documentElement.style.cursor = '';
    document.removeEventListener('mousedown', onSelectMouseDown, true);
    document.removeEventListener('mouseover', onSelectHover, true);
    destroyHighlight();
    destroyIframeOverlays();
    hoveredEl = null;
  }

  function createIframeOverlays() {
    destroyIframeOverlays();
    document.querySelectorAll('iframe').forEach(iframe => {
      const rect = iframe.getBoundingClientRect();
      const ov = document.createElement('div');
      ov.dataset.etool = 'iframeOverlay';
      ov.style.cssText = `
        position: fixed !important;
        left: ${rect.left}px !important;
        top: ${rect.top}px !important;
        width: ${rect.width}px !important;
        height: ${rect.height}px !important;
        z-index: 2147483646 !important;
        pointer-events: all !important;
        cursor: crosshair !important;
        background: transparent !important;
      `;
      ov.addEventListener('mouseover', () => {
        hoveredEl = iframe;
        const r = iframe.getBoundingClientRect();
        if (hoverHighlight) {
          hoverHighlight.style.left    = r.left   + 'px';
          hoverHighlight.style.top     = r.top    + 'px';
          hoverHighlight.style.width   = r.width  + 'px';
          hoverHighlight.style.height  = r.height + 'px';
          hoverHighlight.style.display = 'block';
        }
      });
      ov.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        document.addEventListener('mouseup', eatSelectEvent, true);
        document.addEventListener('click',   eatSelectEvent, true);
        exitSelectingMode();
        selectElement(iframe);
      });
      getAppendTarget().appendChild(ov);
      iframeOverlays.push(ov);
    });
  }

  function destroyIframeOverlays() {
    iframeOverlays.forEach(ov => ov.remove());
    iframeOverlays = [];
  }

  function onSelectHover(e) {
    const t = e.target;
    if (!t || t === document.body || t === document.documentElement) return;
    if (t.dataset && t.dataset.etool) return;
    hoveredEl = t;
    const rect = t.getBoundingClientRect();
    if (hoverHighlight) {
      hoverHighlight.style.left    = rect.left   + 'px';
      hoverHighlight.style.top     = rect.top    + 'px';
      hoverHighlight.style.width   = rect.width  + 'px';
      hoverHighlight.style.height  = rect.height + 'px';
      hoverHighlight.style.display = 'block';
    }
  }

  function onSelectMouseDown(e) {
    const t = e.target;
    if (!t || t === document.body || t === document.documentElement) return;
    if (t.dataset && t.dataset.etool) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    // «Съедаем» mouseup и click, чтобы страничные обработчики не сработали
    document.addEventListener('mouseup', eatSelectEvent, true);
    document.addEventListener('click',   eatSelectEvent, true);
    exitSelectingMode();
    selectElement(t);
  }

  function eatSelectEvent(e) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    document.removeEventListener('mouseup', eatSelectEvent, true);
    document.removeEventListener('click',   eatSelectEvent, true);
  }

  // ── Режим редактирования ─────────────────────────────────────────────────

  function selectElement(el) {
    resetElement();
    selectedEl          = el;
    origTransform       = el.style.transform       || '';
    origTransformOrigin = el.style.transformOrigin || '';
    origZIndex          = el.style.zIndex          || '';
    origPosition        = el.style.position        || '';
    rotation = 0;
    scale    = 1;
    selectedEl.style.transformOrigin = 'center center';
    selectedEl.style.position        = 'relative';
    selectedEl.style.zIndex          = '2147483647';
    applyTransform();
    createOverlay();
    createCompass();
    positionOverlay();
    positionCompass();
    document.addEventListener('mousemove', onEditMouseMove, false);
  }

  function resetElement() {
    if (selectedEl) {
      selectedEl.style.transform       = origTransform;
      selectedEl.style.transformOrigin = origTransformOrigin;
      selectedEl.style.zIndex          = origZIndex;
      selectedEl.style.position        = origPosition;
      selectedEl = null;
    }
    origTransform       = '';
    origTransformOrigin = '';
    origZIndex          = '';
    origPosition        = '';
    rotation = 0;
    scale    = 1;
    document.removeEventListener('mousemove', onEditMouseMove, false);
  }

  let idleTimer = null;

  function scheduleIdleHide() {
    clearTimeout(idleTimer);
    if (DEBUG || dragging) return;
    idleTimer = setTimeout(() => {
      if (overlay) overlay.style.opacity = '0';
      if (compass) compass.style.opacity = '0';
    }, 5000);
  }

  function onEditMouseMove(e) {
    if (!selectedEl) return;
    const t   = e.target;
    const over = t === selectedEl
               || selectedEl.contains(t)
               || (overlay  && overlay.contains(t))
               || (compass  && compass.contains(t));
    const vis = (DEBUG || over || dragging) ? '1' : '0';
    if (overlay) overlay.style.opacity = vis;
    if (compass) compass.style.opacity = vis;

    if (!DEBUG && over) scheduleIdleHide();
  }

  // ── Трансформация ────────────────────────────────────────────────────────

  function applyTransform() {
    if (!selectedEl) return;
    const ours = `rotate(${rotation}deg) scale(${scale})`;
    selectedEl.style.transform = origTransform ? `${origTransform} ${ours}` : ours;
  }

  // ── Highlight ────────────────────────────────────────────────────────────

  function createHighlight() {
    destroyHighlight();
    hoverHighlight = document.createElement('div');
    hoverHighlight.dataset.etool = 'highlight';
      // all: initial;
    hoverHighlight.style.cssText = `
      display: none;
      position: fixed !important;
      box-sizing: border-box !important;
      background: rgba(33, 150, 243, 0.12) !important;
      border: 2px solid rgba(33, 150, 243, 0.55) !important;
      z-index: 2147483646 !important;
      pointer-events: none !important;
      transition: top 0.06s, left 0.06s, width 0.06s, height 0.06s !important;
    `;
    getAppendTarget().appendChild(hoverHighlight);
  }

  function destroyHighlight() {
    if (hoverHighlight) { hoverHighlight.remove(); hoverHighlight = null; }
  }

  // ── Overlay (рамка с угловыми маркерами) ─────────────────────────────────

  function createOverlay() {
    destroyOverlay();
    overlay = document.createElement('div');
    overlay.dataset.etool = 'overlay';
      // all: initial;
    overlay.style.cssText = `
      position: fixed !important;
      box-sizing: border-box !important;
      border: 1px solid #fff !important;
      z-index: 2147483647 !important;
      transform-origin: center center !important;
      pointer-events: none !important;
      opacity: 1 !important;
      transition: opacity 0.15s ease !important;
    `;

    for (const dir of ['nw', 'ne', 'se', 'sw']) {
      overlay.appendChild(createScaleHandle(dir));
    }
    getAppendTarget().appendChild(overlay);
  }

  function createScaleHandle(dir) {
    const h = document.createElement('div');
    h.dataset.etool = dir;
    const pos = {
      nw: 'top:0; left:0;',
      ne: 'top:0; right:0;',
      se: 'bottom:0; right:0;',
      sw: 'bottom:0; left:0;',
    }[dir];
    const cursorMap = { nw: 'nw-resize', ne: 'ne-resize', se: 'se-resize', sw: 'sw-resize' };
    const iconPaths = {
      nw: 'M2.11,2.11h2v2s-2,0-2,0v-2M2.11,6.11h2s0,2,0,2h-2v-2M6.11,2.11h2v2h-2s0-2,0-2M6.11,6.11h2v2h-2v-2M10.11,2.11h2v2h-2s0-2,0-2M2.11,10.11h2s0,2,0,2h-2v-2Z',
      ne: 'M12.11,2.11v2h-2s0-2,0-2h2M8.11,2.11v2s-2,0-2,0v-2h2M12.11,6.11v2h-2v-2s2,0,2,0M8.11,6.11v2h-2v-2h2M12.11,10.11v2h-2v-2s2,0,2,0M4.11,2.11v2s-2,0-2,0v-2h2Z',
      se: 'M12.11,12.11h-2v-2s2,0,2,0v2M12.11,8.11h-2s0-2,0-2h2v2M8.11,12.11h-2v-2h2s0,2,0,2M8.11,8.11h-2v-2h2v2M4.11,12.11h-2v-2h2s0,2,0,2M12.11,4.11h-2s0-2,0-2h2v2Z',
      sw: 'M2.11,12.11v-2h2s0,2,0,2h-2M6.11,12.11v-2s2,0,2,0v2h-2M2.11,8.11v-2h2v2s-2,0-2,0M6.11,8.11v-2h2v2h-2M2.11,4.11v-2h2v2s-2,0-2,0M10.11,12.11v-2s2,0,2,0v2h-2Z',
    };
      // all: initial;
    h.style.cssText = `
      position: absolute !important;
      width: 14px !important;
      height: 14px !important;
      box-sizing: border-box !important;
      pointer-events: all !important;
      cursor: ${cursorMap[dir]} !important;
      z-index: 2147483647 !important;
      ${pos}
    `;
    h.innerHTML = `<svg data-etool="svg" width="14" height="14" viewBox="0 0 14.11 14.11"
         fill="#fff" xmlns="http://www.w3.org/2000/svg"
         style="pointer-events:none;display:block">
      <path d="${iconPaths[dir]}"/>
    </svg>`;
    h.addEventListener('mousedown', onHandleMouseDown);
    return h;
  }

  function destroyOverlay() {
    clearTimeout(idleTimer);
    if (overlay) { overlay.remove(); overlay = null; }
  }

  // ── Позиционирование overlay ──────────────────────────────────────────────
  // Overlay масштабируется через width/height (не scale в transform),
  // поэтому маркеры не уменьшаются вместе с элементом.

  function positionOverlay() {
    if (!selectedEl || !overlay) return;

    const savedT = selectedEl.style.transform;
    selectedEl.style.transform = origTransform || 'none';
    const rect = selectedEl.getBoundingClientRect();
    selectedEl.style.transform = savedT;

    const cx = rect.left + rect.width  / 2;
    const cy = rect.top  + rect.height / 2;
    cachedCenter = { x: cx, y: cy };

    const visualW = rect.width  * scale;
    const visualH = rect.height * scale;

    overlay.style.left            = (cx - visualW / 2) + 'px';
    overlay.style.top             = (cy - visualH / 2) + 'px';
    overlay.style.width           = visualW + 'px';
    overlay.style.height          = visualH + 'px';
    overlay.style.transform       = `rotate(${rotation}deg)`;
    overlay.style.transformOrigin = 'center center';
  }

  // ── Compass — круговой виджет управления ─────────────────────────────────

  function createCompass() {
    destroyCompass();

    const D = COMPASS_R * 2; // диаметр = 100px

    compass = document.createElement('div');
    compass.dataset.etool = 'compass';
      // all: initial;
    compass.style.cssText = `
      position: fixed !important;
      width: ${D}px !important;
      height: ${D}px !important;
      border-radius: 50% !important;
      background: rgb(235,235,235) !important;
      box-sizing: border-box !important;
      z-index: 2147483647 !important;
      pointer-events: all !important;
      box-shadow: rgb(0 0 0 / 34%) 0px 0px 2px 2px inset;
      opacity: 1 !important;
      transition: opacity 0.15s ease !important;
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
    `;


    // Кружок-стрелка на краю (для вращения)
    compassKnobEl = document.createElement('div');
    compassKnobEl.dataset.etool = 'compassRotate';
      // all: initial;
    compassKnobEl.style.cssText = `
      position: absolute !important;
      width: ${KNOB_R * 2}px !important;
      height: ${KNOB_R * 2}px !important;
      border-radius: 50% !important;
      background: #fff !important;
      box-sizing: border-box !important;
      cursor: grab !important;
      pointer-events: all !important;
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      transform: translate(-50%, -50%) !important;
      box-shadow: 0 0 3px 0 #8b8888;
    `;
    compassKnobEl.addEventListener('mousedown', onCompassRotateDown);
    compass.appendChild(compassKnobEl);

    const size = 90;
    // Иконка масштаба в центре — только декорация, без pointer-events
    scaleBtnEl = document.createElement('div');
    scaleBtnEl.dataset.etool = 'compassScaleIcon';
    scaleBtnEl.style.cssText = `
      position: absolute !important;
      left: 50% !important;
      top: 50% !important;
      transform: translate(-50%, -50%) !important;
      pointer-events: all !important;
      cursor: ew-resize !important;
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      width: ${size}px;
      height: ${size}px;
      border-radius: 100%;
      border-radius: 150px;
      background: #ffffff;
      box-shadow: rgb(0 0 0 / 30%) 0px 0px 3px 1px;
    `;
    scaleBtnEl.innerHTML = `
      <svg viewBox="0 0 24 24" style="height: 24px; width: 24px;">
        <path style="pointer-events:none;display:block" fill="#8d8a8a" d="M10.59,12L14.59,8H11V6H18V13H16V9.41L12,13.41V16H20V4H8V12H10.59M22,2V18H12V22H2V12H6V2H22M10,14H4V20H10V14Z"></path>
      </svg>
      `;
    scaleBtnEl.addEventListener('mousedown', onCompassScaleDown);
    compass.appendChild(scaleBtnEl);

    getAppendTarget().appendChild(compass);
  }

  /** Обновить позицию компаса и кружка-стрелки */
  function positionCompass() {
    if (!compass || !selectedEl) return;

    const cx = cachedCenter.x;
    const cy = cachedCenter.y;

    // compassOffsetX — смещение всего компаса при drag масштаба
    compass.style.left = (cx - COMPASS_R + compassOffsetX) + 'px';
    compass.style.top  = (cy - COMPASS_R) + 'px';

    updateCompassKnob();
  }

  /** Передвинуть кружок по орбите и повернуть стрелку внутри */
  function updateCompassKnob() {
    if (!compassKnobEl) return;
    // rotation=0 → кружок сверху (12 часов): стандартный угол = rotation - 90
    const rad = (rotation - 90) * Math.PI / 180;
    const innerOrbit = COMPASS_R - KNOB_R - 3;
    const kx  = COMPASS_R + innerOrbit * Math.cos(rad);
    const ky  = COMPASS_R + innerOrbit * Math.sin(rad);
    compassKnobEl.style.left = kx + 'px';
    compassKnobEl.style.top  = ky + 'px';

    // Стрелка вращается так, чтобы указывать туда, где верх элемента
    // Когда rotation=0 кружок вверху, стрелка смотрит вверх (вдоль радиуса наружу).
    // При любом rotation нужно повернуть SVG на тот же угол.
    // const arrow = compassKnobEl.querySelector('[data-etool="compassArrow"]');
    // if (arrow) arrow.style.transform = `rotate(${rotation}deg)`;
  }

  function destroyCompass() {
    if (compass) { compass.remove(); compass = null; }
    compassKnobEl = null;
    scaleBtnEl    = null;
  }

  // ── Drag: вращение через compass-кружок ──────────────────────────────────

  function onCompassRotateDown(e) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    dragging   = true;
    dragHandle = 'compassRotate';

    // Центр элемента для расчёта угла
    const savedT = selectedEl.style.transform;
    selectedEl.style.transform = origTransform || 'none';
    const rect = selectedEl.getBoundingClientRect();
    selectedEl.style.transform = savedT;
    elCenter = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };

    dragStartAngle = getAngle(e.clientX, e.clientY);
    dragStartRot   = rotation;

    document.body.style.cursor = 'grabbing';
    document.addEventListener('mousemove', onDragMove, true);
    document.addEventListener('mouseup',   endDrag,    true);
  }

  // ── Drag: масштаб через compass-кнопку ───────────────────────────────────

  function onCompassScaleDown(e) {
    // Игнорируем если клик пришёл с кружка-стрелки (он обработает сам)
    if (e.target.closest && e.target.closest('[data-etool="compassRotate"]')) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    dragging        = true;
    dragHandle      = 'compassScale';
    dragScaleStartX = e.clientX;
    dragStartScale  = scale;

    document.body.style.cursor = 'ew-resize';
    document.addEventListener('mousemove', onDragMove, true);
    document.addEventListener('mouseup',   endDrag,    true);
  }

  // ── Drag: угловые маркеры рамки ──────────────────────────────────────────

  function onHandleMouseDown(e) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    dragHandle = e.currentTarget.dataset.etool;
    dragging   = true;

    const savedT = selectedEl.style.transform;
    selectedEl.style.transform = origTransform || 'none';
    const rect = selectedEl.getBoundingClientRect();
    selectedEl.style.transform = savedT;
    elCenter = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };

    dragStartDist  = getDist(e.clientX, e.clientY);
    dragStartScale = scale;

    document.addEventListener('mousemove', onDragMove, true);
    document.addEventListener('mouseup',   endDrag,    true);
  }

  // ── Общий drag move ───────────────────────────────────────────────────────

  function onDragMove(e) {
    if (!dragging) return;
    e.preventDefault();

    if (dragHandle === 'rotate' || dragHandle === 'compassRotate') {
      const angle = getAngle(e.clientX, e.clientY);
      rotation = dragStartRot + (angle - dragStartAngle);
      updateCompassKnob();

    } else if (dragHandle === 'compassScale') {
      const dx = e.clientX - dragScaleStartX;
      scale          = clamp(dragStartScale + dx * SCALE_SENS, 0.05, 50);
      compassOffsetX = dx; // весь компас смещается по X

    } else {
      // Угловые маркеры — масштаб по расстоянию от центра
      const dist = getDist(e.clientX, e.clientY);
      if (dragStartDist > 0) {
        scale = clamp(dragStartScale * (dist / dragStartDist), 0.05, 50);
      }
    }

    applyTransform();
    positionOverlay();
    positionCompass();
  }

  function endDrag(e) {
    document.removeEventListener('mousemove', onDragMove, true);
    document.removeEventListener('mouseup',   endDrag,    true);
    document.body.style.cursor = '';

    // Анимированный возврат компаса на центр элемента
    if (dragHandle === 'compassScale' && compass) {
      compass.style.transition = 'left 0.3s ease, opacity 0.15s ease';
      compassOffsetX = 0;
      positionCompass(); // обновляет left без смещения
      setTimeout(() => {
        if (compass) compass.style.transition = 'opacity 0.15s ease';
      }, 300);
    }

    dragging   = false;
    dragHandle = null;

    scheduleIdleHide();
    if (e) onEditMouseMove(e);
  }

  // ── Утилиты ──────────────────────────────────────────────────────────────

  function getAngle(cx, cy) {
    return Math.atan2(cy - elCenter.y, cx - elCenter.x) * (180 / Math.PI);
  }

  function getDist(cx, cy) {
    return Math.hypot(cx - elCenter.x, cy - elCenter.y);
  }

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

})();
