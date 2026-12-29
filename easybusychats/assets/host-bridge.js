(function () {
  'use strict';

  document.documentElement.dataset.easybusyHostScript = 'loaded';

  const SOURCE_HOST = 'easybusy-bitrix24-host';
  const SOURCE_PLUGIN = 'easybusy-bitrix24-plugin';
  const VERSION = 1;
  const MAX_MESSAGE_AGE = 5 * 60 * 1000;
  const IDENTIFIER = /^[A-Za-z0-9._:@\-]{1,191}$/;
  // The messenger's own id, such as a Signal phone number with "+". Same rule as ChatValidator::isExternalId.
  const EXTERNAL_ID = /^[^\p{C}/\\?#%]{1,191}$/u;
  // Set by "New chat" in a CRM card; the next iframe bootstrap carries the dialog prefill.
  let newChatRequested = false;
  const OPEN_COMMANDS = new Set(['crm:open-contact', 'crm:open-deal', 'ui:open-full-chat']);
  // Commands that can add or remove chat links; the CRM card refreshes its chat list after them.
  const LINK_COMMANDS = new Set([
    'crm:create-contact', 'crm:link-contact', 'crm:unlink-contact',
    'crm:resolve-contact-by-phone', 'crm:select-contact-by-phone',
    'crm:create-deal', 'crm:create-deal-in-bitrix', 'crm:link-deal', 'crm:unlink-deal', 'crm:link-new-chat',
  ]);
  const LINKS_CHANGED_EVENT = 'easybusychats:links-changed';
  // Questions the iframe may ask through ui:confirm; it names a key, the text stays here.
  const CONFIRMS = Object.freeze({
    'ru-RU': {
      cancel: 'Отмена',
      unlinkContact: { text: 'Отвязать чат от контакта и связанных сделок?', ok: 'Отвязать' },
      unlinkDeal: { text: 'Отвязать чат от этой сделки?', ok: 'Отвязать' },
      moveChat: { text: 'Этот чат уже связан с другим контактом. Перенести его сюда? Связи чата со сделками прежнего контакта будут удалены.', ok: 'Перенести' },
    },
    'en-US': {
      cancel: 'Cancel',
      unlinkContact: { text: 'Unlink this chat from the contact and linked deals?', ok: 'Unlink' },
      unlinkDeal: { text: 'Unlink this chat from this deal?', ok: 'Unlink' },
      moveChat: { text: 'This chat is already linked to another contact. Move it here? Its links to that contact\'s deals will be removed.', ok: 'Move' },
    },
    'uk-UA': {
      cancel: 'Скасувати',
      unlinkContact: { text: 'Відв’язати чат від контакту та пов’язаних угод?', ok: 'Відв’язати' },
      unlinkDeal: { text: 'Відв’язати чат від цієї угоди?', ok: 'Відв’язати' },
      moveChat: { text: 'Цей чат уже пов’язаний з іншим контактом. Перенести його сюди? Зв’язки чату з угодами попереднього контакту буде видалено.', ok: 'Перенести' },
    },
  });

  // Asks with the Bitrix message box; resolves false on Cancel, Esc or closing.
  async function confirmAction(key, language) {
    const texts = CONFIRMS[language] || CONFIRMS['ru-RU'];
    const entry = Object.prototype.hasOwnProperty.call(texts, key) && key !== 'cancel' ? texts[key] : null;
    if (!entry) throw { code: 'UNKNOWN_CONFIRM', message: 'Unsupported confirmation.', retryable: false };
    try {
      await window.BX?.Runtime?.loadExtension?.('ui.dialogs.messagebox');
    } catch (_) {
      // Falls back to the browser dialog below.
    }
    const dialogs = window.BX?.UI?.Dialogs;
    if (!dialogs?.MessageBox?.create || !dialogs.MessageBoxButtons) return window.confirm(entry.text);

    return new Promise((resolve) => {
      let settled = false;
      const settle = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      dialogs.MessageBox.create({
        message: entry.text,
        buttons: dialogs.MessageBoxButtons.OK_CANCEL,
        okCaption: entry.ok,
        cancelCaption: texts.cancel,
        onOk: () => { settle(true); return true; },
        onCancel: () => { settle(false); return true; },
        popupOptions: { closeByEsc: true, events: { onClose: () => settle(false) } },
      }).show();
    });
  }

  // Shown by Bitrix after "New chat" links the created chat to the card's record.
  const NEW_CHAT_LINKED = Object.freeze({
    'ru-RU': { contact: 'Чат создан и привязан к контакту.', deal: 'Чат создан и привязан к сделке.' },
    'en-US': { contact: 'The chat was created and linked to the contact.', deal: 'The chat was created and linked to the deal.' },
    'uk-UA': { contact: 'Чат створено та пов’язано з контактом.', deal: 'Чат створено та пов’язано з угодою.' },
  });
  const ACTIONS = Object.freeze({
    'crm:get-context': 'getChatContext',
    'crm:search-contacts': 'searchContacts',
    'crm:create-contact': 'createContact',
    'crm:link-contact': 'linkContact',
    'crm:unlink-contact': 'unlinkContact',
    'crm:resolve-contact-by-phone': 'resolveContactByPhone',
    'crm:select-contact-by-phone': 'selectContactByPhone',
    'crm:search-deals': 'searchDeals',
    'crm:get-deal-form': 'getDealCreateForm',
    'crm:create-deal': 'createDeal',
    'crm:link-deal': 'linkDeal',
    'crm:unlink-deal': 'unlinkDeal',
    'crm:get-contact-chats': 'getContactChats',
    'crm:get-deal-chats': 'getDealChats',
    'auth:refresh': 'getRuntimeBootstrap',
  });

  function safeObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }

  function positiveId(value) {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : 0;
  }

  function parseConfiguration(root) {
    try {
      const config = JSON.parse(root.dataset.bootstrap || '{}');
      if (!config.pluginOrigin || !config.hostOrigin || !config.sessionNonce) return null;
      return config;
    } catch (_) {
      return null;
    }
  }

  function normalizeError(error) {
    const errors = Array.isArray(error?.errors) ? error.errors : [];
    const first = errors[0] || error || {};
    return {
      code: String(first.code || first.error || 'HOST_REQUEST_FAILED'),
      message: String(first.message || 'The Bitrix24 operation could not be completed.'),
      retryable: Boolean(first.customData?.retryable || first.retryable),
    };
  }

  function withTimeout(promise, timeout) {
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => reject({ code: 'HOST_TIMEOUT', message: 'Bitrix24 did not respond in time.', retryable: true }), timeout);
      promise.then(
        (value) => { window.clearTimeout(timer); resolve(value); },
        (error) => { window.clearTimeout(timer); reject(error); },
      );
    });
  }

  function init() {
    const root = document.getElementById('easybusy-host');
    if (!root) return;

    root.dataset.bridgeState = 'initializing';

    const config = parseConfiguration(root);
    const status = root.querySelector('[data-easybusy-host-status]');
    if (!config) {
      root.dataset.bridgeState = 'invalid-config';
      if (status) {
        status.textContent = 'EasyBusy Chats host configuration is invalid.';
        status.classList.add('easybusy-chats__status--error');
      }
      return;
    }

    const timeout = Math.max(3000, Math.min(60000, Number(config.requestTimeout) || 15000));
    let runtimeBootstrapPromise = null;

    async function runBitrixAction(action, payload = {}) {
      if (!window.BX?.ajax?.runAction) {
        throw { code: 'BITRIX_AJAX_UNAVAILABLE', message: 'Bitrix24 AJAX is unavailable.', retryable: true };
      }
      const response = await withTimeout(window.BX.ajax.runAction(`${config.actionPrefix}${action}`, {
        data: payload,
      }), timeout);
      return response?.data || {};
    }

    async function newChatPreset(conversation) {
      const source = safeObject(conversation);
      const payload = positiveId(source.dealId) ? { dealId: positiveId(source.dealId) } : { contactId: positiveId(source.contactId) };
      try {
        return { type: 'auto', ...safeObject((await runBitrixAction('getNewChatPreset', payload)).preset) };
      } catch (_) {
        // The dialog still opens, empty, if the record cannot be read.
        return { type: 'auto' };
      }
    }

    const frame = document.getElementById('easybusy-host-frame');
    if (!frame) {
      root.dataset.bridgeState = 'token-setup';
      return;
    }

    const processed = new Map();

    function pruneProcessed() {
      const threshold = Date.now() - MAX_MESSAGE_AGE;
      processed.forEach((timestamp, id) => {
        if (timestamp < threshold) processed.delete(id);
      });
    }

    function send(type, id, payload, error) {
      frame.contentWindow.postMessage({
        source: SOURCE_HOST,
        version: VERSION,
        sessionNonce: config.sessionNonce,
        id,
        type,
        success: !error,
        payload: payload || {},
        error: error || null,
        timestamp: Date.now(),
      }, config.pluginOrigin);
    }

    function openSlider(url) {
      if (!url || !/^\/(crm\/(contact|deal)\/details\/\d+\/|easybusychats\/)/.test(url)) {
        throw { code: 'INVALID_URL', message: 'The requested Bitrix24 URL is invalid.', retryable: false };
      }
      if (!window.BX?.SidePanel?.Instance) {
        window.location.assign(url);
        return;
      }
      window.BX.SidePanel.Instance.open(url, { cacheable: false });
    }

    function showOpenEntity(key, id) {
      if (positiveId(safeObject(config.conversation)[key]) !== id) return false;
      const tabs = Object.values(window.BX?.Crm?.EntityDetailManager?.items || {})[0]?.getTabManager();
      const mainTab = tabs?.findItemById('main');
      if (!mainTab) return false;
      tabs.selectItem(mainTab);
      // The reload closes any dialog left open in the iframe; deferred so the command result is sent first.
      window.setTimeout(() => { frame.src = frame.src; }, 0);
      return true;
    }

    function handleOpen(type, payload) {
      if (type === 'crm:open-contact') {
        const id = positiveId(payload.contactId);
        if (!id) throw { code: 'INVALID_CRM_ID', message: 'Invalid contact ID.', retryable: false };
        if (!showOpenEntity('contactId', id)) openSlider(`/crm/contact/details/${id}/`);
      } else if (type === 'crm:open-deal') {
        const id = positiveId(payload.dealId);
        if (!id) throw { code: 'INVALID_CRM_ID', message: 'Invalid deal ID.', retryable: false };
        if (!showOpenEntity('dealId', id)) openSlider(`/crm/deal/details/${id}/`);
      } else {
        const query = new URLSearchParams();
        const chat = safeObject(payload.chat);
        ['easyBusyCompanyId', 'chatId', 'accountId', 'provider', 'externalContactId'].forEach((key) => {
          const value = String(chat[key] || '').trim();
          const format = key === 'externalContactId' ? EXTERNAL_ID : IDENTIFIER;
          if (format.test(value)) query.set(key, value);
        });
        openSlider(`/easybusychats/${query.toString() ? `?${query.toString()}` : ''}`);
      }
      return { opened: true };
    }

    // Opens Bitrix's own new-deal form for the chat's contact, for required fields the iframe's
    // dialog cannot edit, and links the deal saved there to the chat. Resolves when the panel closes.
    async function createDealInBitrix(payload) {
      const chat = safeObject(payload.chat);
      const context = await runBitrixAction('getDealCreateForm', { chat });
      const contactId = positiveId(context.contactId);
      const sidePanel = window.BX?.SidePanel?.Instance;
      if (!contactId) throw { code: 'CONTACT_REQUIRED', message: 'Link the chat to a contact first.', retryable: false };
      if (!sidePanel || !window.BX?.addCustomEvent) {
        throw { code: 'BITRIX_UI_UNAVAILABLE', message: 'The Bitrix24 deal form is unavailable here.', retryable: false };
      }
      const query = new URLSearchParams({ contact_id: String(contactId) });
      const categoryId = Number(safeObject(context.form).categoryId);
      if (Number.isSafeInteger(categoryId) && categoryId >= 0) query.set('category_id', String(categoryId));
      const title = String(payload.title || '').trim().slice(0, 255);
      if (title) query.set('title', title);

      const dealId = await new Promise((resolve) => {
        let savedId = 0;
        // Bitrix announces a saved CRM record to other windows through BX.localStorage (BX.Crm.EntityEvent).
        const onStorage = (data) => {
          const value = safeObject(data?.value);
          if (data?.key === 'onCrmEntityCreate' && Number(value.entityTypeId) === 2) {
            savedId = positiveId(value.entityId) || savedId;
          }
        };
        window.BX.addCustomEvent('onLocalStorageSet', onStorage);
        sidePanel.open(`/crm/deal/details/0/?${query.toString()}`, {
          cacheable: false,
          events: {
            onCloseComplete: () => {
              window.BX.removeCustomEvent('onLocalStorageSet', onStorage);
              resolve(savedId);
            },
          },
        });
      });
      if (!dealId) return { created: false };

      return { created: true, dealId, ...(await runBitrixAction('linkDeal', { chat, dealId })) };
    }

    function notifyNewChatLinked() {
      const texts = NEW_CHAT_LINKED[config.language] || NEW_CHAT_LINKED['ru-RU'];
      const text = positiveId(safeObject(config.conversation).dealId) ? texts.deal : texts.contact;
      window.BX?.UI?.Notification?.Center?.notify({ content: text, autoHideDelay: 5000 });
    }

    async function runAction(type, payload) {
      if (OPEN_COMMANDS.has(type)) return handleOpen(type, payload);
      // Waits for the user, so the iframe sends it without a timeout.
      if (type === 'ui:confirm') return { confirmed: await confirmAction(String(payload.key || ''), config.language) };
      // Also waits for the user, while the Bitrix24 deal form is open.
      if (type === 'crm:create-deal-in-bitrix') return createDealInBitrix(payload);
      // The prefill is read for the card's own record, never for one named by the iframe.
      if (type === 'crm:get-new-chat-preset') return { preset: await newChatPreset(config.conversation) };
      if (type === 'crm:link-new-chat') {
        // The record comes from this card, never from the iframe.
        const conversation = safeObject(config.conversation);
        const record = positiveId(conversation.dealId)
          ? { dealId: positiveId(conversation.dealId) }
          : { contactId: positiveId(conversation.contactId) };
        if (!record.dealId && !record.contactId) {
          throw { code: 'UNKNOWN_COMMAND', message: 'Unsupported Bitrix24 command.', retryable: false };
        }
        return runBitrixAction('linkNewChat', { chat: safeObject(payload.chat), replace: payload.replace === true, ...record });
      }
      const action = ACTIONS[type];
      if (!action) throw { code: 'UNKNOWN_COMMAND', message: 'Unsupported Bitrix24 command.', retryable: false };
      return runBitrixAction(action, payload);
    }

    window.addEventListener('message', async (event) => {
      root.dataset.bridgeMessages = String((Number(root.dataset.bridgeMessages) || 0) + 1);
      if (event.source !== frame.contentWindow) {
        root.dataset.bridgeLastReject = 'window';
        return;
      }
      if (event.origin !== config.pluginOrigin) {
        root.dataset.bridgeLastReject = 'origin';
        return;
      }
      const message = safeObject(event.data);
      if (message.source !== SOURCE_PLUGIN || Number(message.version) !== VERSION) {
        root.dataset.bridgeLastReject = 'protocol';
        return;
      }
      if (typeof message.id !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(message.id)) {
        root.dataset.bridgeLastReject = 'id';
        return;
      }
      if (!Number.isFinite(message.timestamp) || Math.abs(Date.now() - message.timestamp) > MAX_MESSAGE_AGE) {
        root.dataset.bridgeLastReject = 'timestamp';
        return;
      }
      if (message.type !== 'host:ready' && message.sessionNonce !== config.sessionNonce) {
        root.dataset.bridgeLastReject = 'nonce';
        return;
      }
      pruneProcessed();
      if (processed.has(message.id)) return;
      processed.set(message.id, Date.now());
      root.dataset.bridgeLastReject = '';

      if (message.type === 'host:ready') {
        if (status) status.hidden = true;
        try {
          // Shared only while in flight: host:ready repeats during the handshake, and a reloaded iframe needs a new token.
          // The "New chat" prefill joins the same promise, so a retried host:ready still gets it.
          if (!runtimeBootstrapPromise) {
            const withNewChat = newChatRequested;
            newChatRequested = false;
            runtimeBootstrapPromise = Promise.all([
              runBitrixAction('getRuntimeBootstrap'),
              withNewChat ? newChatPreset(config.conversation) : null,
            ]).then(([runtime, newChat]) => (newChat ? { ...runtime, newChat } : runtime)).finally(() => {
              runtimeBootstrapPromise = null;
            });
          }
          const runtime = await runtimeBootstrapPromise;
          root.dataset.bridgeState = 'connected';
          send('host:bootstrap', message.id, { ...config, ...runtime }, null);
        } catch (error) {
          root.dataset.bridgeState = 'runtime-error';
          const normalized = normalizeError(error);
          if (status) {
            status.hidden = false;
            status.textContent = normalized.message;
            status.classList.add('easybusy-chats__status--error');
          }
          send('host:bootstrap', message.id, {}, normalized);
        }
        return;
      }

      try {
        const payload = await runAction(String(message.type || ''), safeObject(message.payload));
        send(`${message.type}:result`, message.id, payload, null);
        if (LINK_COMMANDS.has(message.type)) window.dispatchEvent(new CustomEvent(LINKS_CHANGED_EVENT));
        if (message.type === 'crm:link-new-chat') notifyNewChatLinked();
      } catch (error) {
        send(`${message.type}:result`, message.id, {}, normalizeError(error));
      }
    });
    root.dataset.bridgeState = 'listening';
  }

  window.EasyBusyHostBridge = Object.freeze({
    init,
    requestNewChat: () => { newChatRequested = true; },
    confirm: confirmAction,
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
