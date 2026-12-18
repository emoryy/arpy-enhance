/**
 * Batch Submission Module
 * Handles batch work hour entry submission
 */

import { parseBatchData } from '../parser/batch-parser.js';
import { DEBUG } from '../constants.js';
import { favorites } from '../favorites/favorites-manager.js';
import { monacoEditorInstance } from '../monaco/monaco-setup.js';
import { status } from '../utils/dom-helpers.js';

// Countdown timer reference
let countdownTimer = null;

// Cancellation flag for stopping submission
let isCancelled = false;

// Retry configuration. Only transient failures are retried: a network error (status 0)
// or a gateway error. Anything else (e.g. Arpy's bare 500 for a too long description)
// fails the same way every time, so the batch stops at once and can be resumed after a fix.
const MAX_RETRIES = 5;
const RETRY_BASE_DELAY_MS = 2000;
const RETRYABLE_STATUSES = new Set([0, 502, 503, 504]);

// The fields that end up in Arpy; used to check on resume that the already sent
// entries are still the same in the editor.
const SUBMITTED_FIELDS = [
  'project_id',
  'todo_list_id',
  'todo_item_id',
  'time_entry[date]',
  'time_entry[hours]',
  'time_entry[description]',
  'time_entry[issue_number]',
];

// State preserved for resume functionality: the entries already sent in this batch
let pendingBatchState = null;

function entrySignature(entry) {
  return JSON.stringify(SUBMITTED_FIELDS.map((field) => entry[field] ?? null));
}

function describeEntry(entry) {
  const description = entry['time_entry[description]'] || '';
  const shortDescription = description.length > 50 ? `${description.slice(0, 50)}…` : description;
  return `${entry['time_entry[date]']} ${entry['time_entry[hours]']}h ${shortDescription}`;
}

function getEditorValue() {
  return monacoEditorInstance ? monacoEditorInstance.getValue() : document.getElementById('batch-textarea').value;
}

/**
 * Re-parse the editor for a resume. The entries sent so far must still be the
 * first ones, unchanged; the rest (including a fixed failing entry) is sent next.
 * Returns { entries } or { error }.
 */
async function prepareResume(sent) {
  const parsed = await parseBatchData(getEditorValue(), favorites, { nometa: !DEBUG, silent: true });
  if (parsed.errors?.length) {
    return { error: `A szövegben ${parsed.errors.length} hiba van, javítsd ki a folytatás előtt.` };
  }
  const entries = parsed.data || [];
  const changedIndex = sent.findIndex((entry, i) => !entries[i] || entrySignature(entries[i]) !== entrySignature(entry));
  if (changedIndex !== -1) {
    return {
      error: `Nem folytatható: a már elküldött ${changedIndex + 1}. bejegyzés (${escapeHtml(describeEntry(sent[changedIndex]))}) ` +
        `megváltozott vagy hiányzik a szövegből. Állítsd vissza, vagy töröld a már elküldött sorokat és küldd újra az elejéről.`,
    };
  }
  const missingCategory = entries.slice(sent.length).find((entry) => !entry.project_id);
  if (missingCategory) {
    return { error: `Kategória hiányzik: ${escapeHtml(describeEntry(missingCategory))}` };
  }
  return { entries };
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function clearCountdown() {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

function showRetryStatus(attempt, maxRetries, delayMs, httpStatus) {
  const targetTime = Date.now() + delayMs;
  const updateCountdown = () => {
    const remaining = Math.max(0, Math.ceil((targetTime - Date.now()) / 1000));
    status(
      `<span class="status-retry"><i class="icon-warning-sign"></i> Hiba (HTTP ${httpStatus}) &mdash; ` +
      `újrapróbálás <strong>${attempt}/${maxRetries}</strong>, ` +
      `<span class="status-countdown">${remaining}s</span></span>`,
      'error',
      { html: true }
    );
  };
  clearCountdown();
  updateCountdown();
  countdownTimer = setInterval(updateCountdown, 1000);
}

/**
 * Setup batch submit button handler
 */
export function setupBatchSubmitButton() {
  const $submitButton = $("#submit-batch-button");
  const $stopButton = $("#stop-batch-button");
  const $resumeButton = $("#resume-batch-button");

  // Stop button click handler
  $stopButton.on("click", function() {
    isCancelled = true;
  });

  // Resume button click handler: continues with the current editor content, so a
  // failing entry can be fixed in the editor before resuming.
  $resumeButton.on("click", async function() {
    if (!pendingBatchState || $resumeButton.prop('disabled')) return;
    $resumeButton.prop('disabled', true);
    const { sent } = pendingBatchState;
    const result = await prepareResume(sent);
    $resumeButton.prop('disabled', false);
    if (result.error) {
      status(`<span class="status-retry"><i class="icon-remove-sign"></i> ${result.error}</span>`, 'error', { html: true });
      return;
    }
    $resumeButton.hide();
    pendingBatchState = null;
    startBatchSubmission($submitButton, $stopButton, $resumeButton, result.entries.slice(sent.length), sent, result.entries.length);
  });

  $submitButton.button().on("click", async function() {
    const $button = $(this);

    // Prevent double-click while saving
    if ($button.prop('disabled')) {
      return;
    }

    console.log("batch button pressed");
    status('');
    const parsedBatchData = (await parseBatchData(getEditorValue(), favorites, { nometa: !DEBUG, silent: true })).data;

    pendingBatchState = null;
    $resumeButton.hide();
    startBatchSubmission($button, $stopButton, $resumeButton, parsedBatchData, [], parsedBatchData.length);
  });
}

/**
 * Post a single entry with retry logic (exponential backoff)
 * Returns a promise that resolves on success, rejects if retries exhausted or cancelled.
 */
function postWithRetry(entryData, onRetryStatus) {
  return new Promise((resolve, reject) => {
    let attempt = 0;

    const tryPost = function() {
      if (isCancelled) {
        reject({ reason: 'cancelled' });
        return;
      }

      attempt++;

      if (DEBUG) {
        window.setTimeout(() => {
          console.log(entryData);
          resolve();
        }, 300);
        return;
      }

      $.post('/timelog', entryData)
        .done(() => resolve())
        .fail((jqXHR) => {
          if (isCancelled) {
            reject({ reason: 'cancelled' });
            return;
          }
          if (!RETRYABLE_STATUSES.has(jqXHR.status)) {
            reject({ reason: 'http_error', httpStatus: jqXHR.status });
            return;
          }
          if (attempt >= MAX_RETRIES) {
            reject({ reason: 'max_retries', httpStatus: jqXHR.status });
            return;
          }
          const delay = RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1);
          if (onRetryStatus) {
            onRetryStatus(attempt, MAX_RETRIES, delay, jqXHR.status);
          }
          waitWithCancelCheck(delay).then(tryPost).catch(() => reject({ reason: 'cancelled' }));
        });
    };

    tryPost();
  });
}

/**
 * Wait for a delay, but check cancellation periodically so the stop button stays responsive.
 */
function waitWithCancelCheck(delayMs) {
  return new Promise((resolve, reject) => {
    const checkInterval = 200;
    let elapsed = 0;

    const tick = function() {
      if (isCancelled) {
        reject();
        return;
      }
      elapsed += checkInterval;
      if (elapsed >= delayMs) {
        resolve();
      } else {
        window.setTimeout(tick, checkInterval);
      }
    };

    window.setTimeout(tick, Math.min(checkInterval, delayMs));
  });
}

/**
 * Run the batch submission loop. `sent` holds the entries of this batch already
 * accepted by Arpy (non-empty when resuming).
 */
function startBatchSubmission($button, $stopButton, $resumeButton, remaining, sent, total) {
  isCancelled = false;
  remaining = [...remaining];
  sent = [...sent];
  let completed = sent.length;

  // Set loading state
  $button.prop('disabled', true);
  $button.addClass('loading');
  $button.find('.btn-icon').addClass('spinning');
  $stopButton.show();

  const progressElement = window.document.getElementById("enhance-progress");
  progressElement.style.display = "block";
  const progressElementBar = window.document.getElementById("enhance-progress-bar");

  const $btnText = $button.find('.btn-text');
  const originalText = $btnText.text();

  const resetUI = function() {
    $button.prop('disabled', false);
    $button.removeClass('loading');
    $button.find('.btn-icon').removeClass('spinning');
    $btnText.text(originalText);
    progressElement.style.display = "none";
    $stopButton.hide();
  };

  const updateProgress = function() {
    $btnText.text(` ${completed} / ${total}`);
    progressElementBar.style.width = `${completed / total * 100}%`;
    status(`${completed}/${total} elküldve`);
  };

  const postNext = async function() {
    updateProgress();

    if (!remaining.length) {
      if (!DEBUG) {
        window.location.reload();
      } else {
        resetUI();
      }
      return;
    }

    const entry = remaining[0];
    try {
      await postWithRetry(entry, (attempt, maxRetries, delay, httpStatus) => {
        showRetryStatus(attempt, maxRetries, delay, httpStatus);
        $btnText.html(` ${completed} / ${total} <i class="icon-warning-sign icon-white"></i>`);
      });
      clearCountdown();
      sent.push(remaining.shift());
      completed++;
      postNext();
    } catch (error) {
      const { reason, httpStatus } = error || {};
      clearCountdown();
      pendingBatchState = { sent };
      resetUI();
      $resumeButton.show();
      if (reason === 'cancelled') {
        status(`Megszakítva: ${completed}/${total} elküldve`);
        return;
      }
      const failure = reason === 'max_retries'
        ? `Sikertelen küldés <strong>${MAX_RETRIES}</strong> próbálkozás után (HTTP ${httpStatus})`
        : `Az Arpy elutasította a bejegyzést (HTTP ${httpStatus})`;
      status(
        `<span class="status-retry"><i class="icon-remove-sign"></i> ${failure}: ${escapeHtml(describeEntry(entry))}. ` +
        `<strong>${completed}/${total}</strong> elküldve. A sort a szerkesztőben javíthatod, a Folytatás az aktuális szövegből folytatja.</span>`,
        'error',
        { html: true }
      );
    }
  };

  postNext();
}
