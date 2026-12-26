// ==UserScript==
// @name         自动刷课
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  适用于 e-learning.moe.edu.cn：自动播放、自动切换下一集、自动进入下一门未完成课程
// @author       huyansheng
// @match        https://e-learning.moe.edu.cn/*
// @icon         https://www.google.com/s2/favicons?domain=e-learning.moe.edu.cn
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  if (window.__moeAutoCourse) return;
  window.__moeAutoCourse = true;

  const MY_COURSE_URL = '/program/online_learning.php?act=my_course';
  const SKIP_KEY = 'moe_auto_skip_courses';
  const SKIP_TTL = 5 * 60 * 1000; // 刚学完的课程先跳过，避免服务端状态未同步时重复进入
  const DIALOG_CONFIRM_DELAY = 3000; // 等页面的 doFlush 计时请求完成后，再点弹窗确认
  const FINISH_FALLBACK_DELAY = 8000; // 页面自身没弹弹窗时，兜底切到下一集
  const PLAY_RETRY_INTERVAL = 1500;

  let tipEl = null;
  let tipStatus = '';
  let tipEvent = '';

  function renderTip() {
    if (!document.body) return;
    if (!tipEl) {
      tipEl = document.createElement('div');
      tipEl.id = 'moe-tip';
      Object.assign(tipEl.style, {
        position: 'fixed',
        left: '20px',
        top: '20px',
        zIndex: '99999',
        background: 'rgba(255, 255, 255, 0.95)',
        color: '#333',
        padding: '8px 12px',
        borderRadius: '4px',
        boxShadow: '0 1px 4px rgba(0, 0, 0, 0.25)',
        fontSize: '14px',
        lineHeight: '1.6',
        maxWidth: '560px',
        pointerEvents: 'none',
      });
      const statusLine = document.createElement('div');
      statusLine.id = 'moe-tip-status';
      const eventLine = document.createElement('div');
      eventLine.id = 'moe-tip-event';
      eventLine.style.color = '#666';
      tipEl.appendChild(statusLine);
      tipEl.appendChild(eventLine);
      document.body.appendChild(tipEl);
    }
    tipEl.querySelector('#moe-tip-status').textContent = tipStatus || '自动刷课运行中';
    tipEl.querySelector('#moe-tip-event').textContent = tipEvent;
  }

  function setStatus(text) {
    tipStatus = text;
    renderTip();
  }

  function log(...args) {
    console.log('[自动刷课]', ...args);
    tipEvent = args.join(' ');
    renderTip();
  }

  function isLoginPage() {
    return !!document.querySelector('#username') || !!document.querySelector('.wrap-login');
  }

  function formatTime(seconds) {
    if (!isFinite(seconds) || seconds < 0) return '--:--';
    const total = Math.floor(seconds);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  // ---------------- 课程列表页 ----------------

  function loadSkipMap() {
    try {
      const parsed = JSON.parse(sessionStorage.getItem(SKIP_KEY) || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
      return {};
    }
  }

  function markCourseDoneRecently(programId) {
    if (!programId) return;
    const map = loadSkipMap();
    map[programId] = Date.now();
    try {
      sessionStorage.setItem(SKIP_KEY, JSON.stringify(map));
    } catch (e) {
      // 忽略存储异常
    }
  }

  function isCourseDoneRecently(programId) {
    const at = loadSkipMap()[programId];
    return !!at && Date.now() - at < SKIP_TTL;
  }

  function parseCourseUrlFromRow(row) {
    const link = row.querySelector('[onclick*="detail("]');
    if (!link) return null;
    const match = (link.getAttribute('onclick') || '').match(/detail\('([^']+)'\)/);
    return match ? match[1] : null;
  }

  function runMyCourse() {
    if (isLoginPage()) {
      setStatus('登录状态已失效，请重新登录');
      return;
    }

    const rows = Array.from(document.querySelectorAll('tr.study_status_1'));
    const pending = [];
    for (const row of rows) {
      const url = parseCourseUrlFromRow(row);
      if (!url) continue;
      let programId = '';
      try {
        programId = new URL(url, location.origin).searchParams.get('programid') || '';
      } catch (e) {
        continue;
      }
      if (!programId) continue;
      const titleEl = row.querySelector('.list-two a');
      pending.push({
        programId,
        url,
        title: titleEl ? titleEl.textContent.trim() : programId,
      });
    }

    if (!pending.length) {
      setStatus('全部课程已学习完毕');
      log('没有进行中的课程');
      return;
    }

    const next = pending.find((course) => !isCourseDoneRecently(course.programId));
    if (!next) {
      setStatus(`剩余 ${pending.length} 门课程等待服务端同步完成状态，60 秒后刷新`);
      log('暂无可进入的课程，稍后刷新列表');
      setTimeout(() => location.reload(), 60 * 1000);
      return;
    }

    setStatus(`进入课程：${next.title}`);
    log('打开课程', next.programId);
    location.href = next.url;
  }

  // ---------------- 课程播放页 ----------------

  function getProgramId() {
    const input = document.querySelector('#programid');
    if (input && input.value) return input.value;
    return new URL(location.href).searchParams.get('programid') || '';
  }

  function getVideo() {
    return document.querySelector('#vedioPlay video') || document.querySelector('video');
  }

  function getProgressPercent() {
    const bar = document.querySelector('.layui-progress-bar');
    if (bar) {
      const value = parseFloat(bar.getAttribute('lay-percent'));
      if (!isNaN(value)) return value;
    }
    const text = document.querySelector('.layui-progress-text');
    if (text) {
      const value = parseFloat(text.textContent);
      if (!isNaN(value)) return value;
    }
    return null;
  }

  function getVisibleDialog() {
    return (
      Array.from(document.querySelectorAll('.layui-layer')).find((el) => {
        if (!el.querySelector('.layui-layer-btn0')) return false;
        if (el.getClientRects().length === 0) return false;
        const style = getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden';
      }) || null
    );
  }

  let dialogState = null;
  let clickedDialog = null;

  function checkDialogs() {
    const dialog = getVisibleDialog();
    if (!dialog) {
      dialogState = null;
      return;
    }
    if (dialog === clickedDialog) return;

    if (!dialogState || dialogState.el !== dialog) {
      const contentEl = dialog.querySelector('.layui-layer-content');
      const text = (contentEl ? contentEl.textContent : dialog.textContent || '').trim().slice(0, 80);
      dialogState = { el: dialog, text, readyAt: Date.now() + DIALOG_CONFIRM_DELAY };
      log(`发现弹窗「${text}」，${DIALOG_CONFIRM_DELAY / 1000} 秒后确认`);
      return;
    }
    if (Date.now() < dialogState.readyAt) return;

    const btn = dialog.querySelector('.layui-layer-btn0');
    const btnText = (btn.textContent || '').trim();
    if (/已学完|返回课程列表/.test(`${dialogState.text} ${btnText}`)) {
      markCourseDoneRecently(getProgramId());
    }
    clickedDialog = dialog;
    dialogState = null;
    log(`点击弹窗按钮「${btnText}」`);
    btn.click();
  }

  let lastPlayTry = 0;
  let playFailing = false;
  let playingAnnounced = false;

  function ensurePlaying(video) {
    if (!video || video.ended || navigating) return;
    if (!video.muted) video.muted = true;
    if (!video.paused) {
      if (!playingAnnounced) {
        playingAnnounced = true;
        log('视频开始播放');
      }
      return;
    }
    playingAnnounced = false;
    const now = Date.now();
    if (now - lastPlayTry < PLAY_RETRY_INTERVAL) return;
    lastPlayTry = now;

    const promise = video.play();
    if (promise && typeof promise.then === 'function') {
      promise.catch((err) => {
        if (!playFailing) {
          playFailing = true;
          console.warn('[自动刷课] play() 失败：', (err && err.message) || err);
        }
        const playIcon = document.querySelector('.xgplayer-icon-play');
        if (playIcon) playIcon.click();
      });
    }
  }

  let finishAt = 0;
  let navigating = false;

  function goNext() {
    if (navigating) return;
    navigating = true;
    const episodes = Array.from(document.querySelectorAll('#course-number .episode'));
    const activeIndex = episodes.findIndex((el) => el.classList.contains('active'));
    const nextEl = activeIndex >= 0 ? episodes[activeIndex + 1] : null;
    if (nextEl) {
      const onclick = nextEl.getAttribute('onclick') || '';
      const match = onclick.match(/location\.href\s*=\s*['"]([^'"]+)['"]/);
      setStatus(`切换到下一集（第 ${activeIndex + 2} 集）`);
      log('本集结束，切换下一集');
      if (match) {
        location.href = new URL(match[1], location.href).href;
      } else {
        nextEl.click();
      }
      return;
    }
    setStatus('本课程已播放完毕，返回课程列表');
    log('整门课程播放结束');
    markCourseDoneRecently(getProgramId());
    location.href = MY_COURSE_URL;
  }

  function handleFinish(video, progress) {
    const ended = !!(video && video.ended);
    const completed = progress !== null && progress >= 100;
    if (!ended && !completed) {
      finishAt = 0;
      return;
    }
    if (!finishAt) {
      finishAt = Date.now();
      log(ended ? '视频播放结束，等待站点处理' : `进度已达 ${progress}%`);
      return;
    }
    // 页面自己的 ended 回调会弹窗，交给 checkDialogs 点击
    if (getVisibleDialog() || clickedDialog) return;
    if (Date.now() - finishAt < FINISH_FALLBACK_DELAY) return;
    goNext();
  }

  function tickProgram() {
    if (isLoginPage()) {
      setStatus('登录状态已失效，请重新登录');
      return;
    }
    checkDialogs();
    const video = getVideo();
    if (!video) {
      setStatus('等待播放器加载…');
      return;
    }
    ensurePlaying(video);

    const progress = getProgressPercent();
    const episodes = Array.from(document.querySelectorAll('#course-number .episode'));
    const activeIndex = episodes.findIndex((el) => el.classList.contains('active'));
    const episodeText =
      episodes.length && activeIndex >= 0 ? `第 ${activeIndex + 1}/${episodes.length} 集` : '';
    const progressText = progress === null ? '进度 --' : `进度 ${Math.round(progress)}%`;
    const stateText = video.ended ? '已结束' : video.paused ? '已暂停' : '播放中';
    setStatus(
      `${episodeText} ${formatTime(video.currentTime)}/${formatTime(video.duration)} ${progressText} ${stateText}`.trim(),
    );
    handleFinish(video, progress);
  }

  function initProgram() {
    log('播放页已启动自动刷课');
    tickProgram();
    setInterval(() => {
      try {
        tickProgram();
      } catch (e) {
        console.error('[自动刷课] tick 出错', e);
      }
    }, 1000);
  }

  // ---------------- 启动 ----------------

  function boot() {
    const path = location.pathname;
    if (path === '/program/online_learning.php' && new URLSearchParams(location.search).get('act') === 'my_course') {
      runMyCourse();
    } else if (path === '/program/program.php' && document.querySelector('#vedioPlay')) {
      initProgram();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
