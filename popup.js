'use strict';

document.addEventListener('DOMContentLoaded', async () => {
  const btn         = document.getElementById('toggleBtn');
  const reselectBtn = document.getElementById('reselectBtn');
  const statusEl    = document.getElementById('status');
  const hints       = document.getElementById('hints');

  // ---- Get current tab ----
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  const forbidden = /^(chrome|chrome-extension|edge|about|moz-extension):\/\//;
  if (!tab?.url || forbidden.test(tab.url)) {
    btn.disabled = true;
    setStatus('Не работает на этой странице', false);
    return;
  }

  /**
   * Отправить сообщение content-скрипту.
   * При ошибке (скрипт ещё не внедрён) — внедряем через scripting API и повторяем.
   */
  async function sendMsg(action) {
    try {
      return await chrome.tabs.sendMessage(tab.id, { action });
    } catch {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content.js'],
      });
      return await chrome.tabs.sendMessage(tab.id, { action });
    }
  }

  // ---- Query current state ----
  let isActive     = false;
  let hasSelection = false;
  try {
    const resp = await sendMsg('getState');
    isActive     = resp?.isActive     ?? false;
    hasSelection = resp?.hasSelection ?? false;
  } catch {
    isActive     = false;
    hasSelection = false;
  }

  renderUI(isActive, hasSelection);

  // ---- Toggle active ----
  btn.addEventListener('click', async () => {
    const nextState = !isActive;
    const action    = nextState ? 'activate' : 'deactivate';
    try {
      await sendMsg(action);
      isActive     = nextState;
      hasSelection = false; // после deactivate выбора нет
    } catch (err) {
      console.error('[Transform Tool] popup error:', err);
    }
    renderUI(isActive, hasSelection);
  });

  // ---- Reselect ----
  reselectBtn.addEventListener('click', async () => {
    try {
      await sendMsg('reselect');
      hasSelection = false;
    } catch (err) {
      console.error('[Transform Tool] reselect error:', err);
    }
    renderUI(isActive, hasSelection);
  });

  // ---- Render ----
  function renderUI(active, selected) {
    if (active) {
      btn.querySelector('.btn-label').textContent = 'Выключить';
      btn.querySelector('.btn-icon').textContent  = '■';
      btn.classList.add('active');
      hints.classList.add('visible');

      if (selected) {
        setStatus('Элемент выбран — управляй маркерами', true);
        reselectBtn.style.display = 'flex';
      } else {
        setStatus('Активен — кликни на элемент страницы', true);
        reselectBtn.style.display = 'none';
      }
    } else {
      btn.querySelector('.btn-label').textContent = 'Включить';
      btn.querySelector('.btn-icon').textContent  = '▶';
      btn.classList.remove('active');
      setStatus('Выключен', false);
      hints.classList.remove('visible');
      reselectBtn.style.display = 'none';
    }
  }

  function setStatus(text, active) {
    statusEl.textContent = text;
    statusEl.classList.toggle('active', active);
  }
});
