// i18n.js — shared UI string table (en + vi) for the chosen display language: welcome.html,
// popup.js, content.js badges, background.js tooltip. Loaded into contexts that cannot share ES
// modules (content script, service worker via importScripts, extension pages via <script>), so it
// defines the globals STRINGS / t() / displayLabel().
// NOT used for: developer console logs (they stay English so the docs can quote exact text), or
// the classifier's own label strings (content.js NEUTRAL_LABEL/GAMBLING_OPERATOR_LABEL/
// SOCIAL_CASINO_LABEL — the fine-tuned model's native label IDs; displayLabel() is the
// display-only layer for those).

const UI_LANGUAGE_STORAGE_KEY = 'uiLanguage';
const DEFAULT_UI_LANGUAGE = 'vi'; // the original behavior; installs that predate the welcome flow are unchanged

// Maps each internal model-facing label ID to a STRINGS key, kept separate from STRINGS so
// classifier text and display text are never conflated.
const LABEL_DISPLAY_KEYS = {
  gambling_operator: 'label_gambling_operator',
  social_casino: 'label_social_casino'
};

const STRINGS = {
  en: {
    // Labels stay lowercase (also used mid-sentence); content.js capitalizes the badge's first letter (R133).
    label_gambling_operator: 'gambling operator site, or a page carrying its ads',
    label_social_casino: 'page with a social casino game: a gambling-style game played with virtual coins',
    badge_ad_flagged: 'gambling-related ad detected — this page itself may not be a gambling site — {score}%',
    badge_canvas_game_flagged: 'social casino game detected — {score}%',
    badge_content_flagged: '{label} — {score}%',
    badge_borderline: 'borderline — {score}% ({label}, low confidence)',
    // "No gambling content", not "no risk": AwareNet only looks for gambling; no warning must not
    // read as "this site is safe" (R146).
    badge_clean: 'no gambling content detected — {score}%',
    badge_untranslatable: ' ({countPhrase} need on-device translation to check — click the toolbar icon to enable)',
    // Translation failed for a reason the user cannot fix from the popup (language not supported,
    // degenerate output, runtime error), so no instruction (R144).
    badge_unchecked: ' ({countPhrase} could not be checked)',
    badge_pooled: ' (this reading combined multiple short page fragments)',
    badge_dismiss: "Not gambling content? Don't check this site again",
    // Explainer (E1/E2, docs/edu_intervention_proposal.txt). Badge CTA = a question per kind
    // (R131), hedged ("might"): a page can be a false positive.
    badge_why: 'How might this page be manipulating you?',
    badge_why_ad: 'What trick is this ad using?',
    edu_heading: 'Why am I seeing this?',
    // Toggle labels: the trigger is collapsed until asked for (R143).
    edu_trigger_text: 'See what triggered the warning',
    edu_trigger_ad: 'See the ad that was removed',
    edu_trigger_canvas: 'See the signs of a casino-style game',
    edu_canvas_frame: 'a large game canvas',
    // Card v2 series tags (R132): "{n}" = the card's fixed number in its series.
    edu_series_social: 'Social casino games #{n}',
    edu_series_operator: "The house's schemes #{n}",
    edu_series_ad: 'Gambling ads #{n}',
    edu_more: 'See more',
    edu_less: 'Show less',
    edu_next_tip: 'Show another',
    edu_close: 'Close',
    edu_source: 'Source: {source}',
    toolbar_title_default: 'AwareNet',
    toolbar_title_pending: 'AwareNet — click to enable on-device translation (needed to classify some pages)',

    popup_h1: 'On-device translation',
    popup_intro:
      "Pages that aren't in English are translated on-device before being scanned for gambling-related content. Chrome's built-in translator can only download its model the first time after a real click — so click the button below to enable it.",
    popup_pending_intro: "Needed for the pages you've recently visited:",
    popup_item_lang_detector: 'Language detector',
    popup_item_translator: '{lang} → English',
    popup_btn_enable_default: 'Enable on-device translation',
    popup_btn_enable_count: 'Enable ({count})',
    popup_status_unsupported:
      "This version of Chrome doesn't support the built-in translation API — the extension won't be able to check non-English pages until you update Chrome.",
    popup_status_checking_detector: 'Checking the language detector…',
    popup_status_detector_progress: 'Language detector: {pct}%',
    popup_status_checking_translator: 'Checking the {label} translator…',
    popup_status_translator_progress: '{label}: {pct}%',
    popup_status_done: '✓ Ready. Reload any open tabs to use on-device translation.',
    popup_status_error: "Couldn't enable translation: {err}",

    popup_exposure_heading: '📊 Exposure log',
    popup_exposure_empty: 'No pages flagged yet.',
    popup_exposure_flagged_stat: '{count} flagged',
    popup_exposure_ads_stat: '{count} removed',
    popup_dismissed_heading: '🚫 Dismissed',
    popup_dismissed_empty: "You haven't dismissed anything.",
    popup_dismissed_undo: 'Show warnings again',
    popup_dismissed_translation_row: 'On-device translation prompt',
    popup_dismissed_translation_undo: 'Show again',
    popup_panel_dismiss: 'Hide this — the detected languages may be wrong',

    welcome_done_heading: "You're all set!",
    welcome_done_body: 'AwareNet is ready to go. This tab will close automatically.'
  },
  vi: {
    label_gambling_operator: 'trang của nhà cái cờ bạc, hoặc có nội dung quảng cáo cho nhà cái',
    // "xu ảo", not "không dùng tiền thật": players CAN pay real money for coins (R133).
    label_social_casino: 'trang có game casino xã hội, loại game mô phỏng cờ bạc bằng xu ảo',
    badge_ad_flagged: 'phát hiện quảng cáo liên quan đến cờ bạc ({score}%), nhưng bản thân trang này có thể không phải trang cờ bạc',
    badge_canvas_game_flagged: 'phát hiện game casino xã hội ({score}%)',
    badge_content_flagged: '{label} ({score}%)',
    badge_borderline: 'chưa đủ chắc chắn ({score}%, {label}, độ tin cậy thấp)',
    badge_clean: 'không phát hiện nội dung cờ bạc ({score}%)',
    badge_untranslatable: ' ({countPhrase} chưa thể kiểm tra vì cần bật tính năng dịch trên thiết bị. Nhấp vào biểu tượng trên thanh công cụ để bật)',
    badge_unchecked: ' ({countPhrase} chưa kiểm tra được)',
    badge_pooled: ' (kết quả được tổng hợp từ nhiều đoạn văn bản ngắn trên trang)',
    badge_dismiss: 'Không phải nội dung cờ bạc? Đừng kiểm tra trang này nữa',
    // Wording history: R127 (natural Vietnamese), R131 (question CTA), R133 (series name, trigger label).
    badge_why: 'Trang này có thể đang thao túng bạn thế nào?',
    badge_why_ad: 'Quảng cáo này đang dùng chiêu gì?',
    edu_heading: 'Vì sao có cảnh báo này?',
    edu_trigger_text: 'Xem nội dung kích hoạt cảnh báo',
    edu_trigger_ad: 'Xem quảng cáo vừa được tiện ích gỡ đi',
    edu_trigger_canvas: 'Xem dấu hiệu cho thấy đây là game kiểu casino',
    edu_canvas_frame: 'một khung game lớn',
    edu_series_social: 'Game casino xã hội #{n}',
    edu_series_operator: 'Thủ đoạn của nhà cái #{n}',
    edu_series_ad: 'Quảng cáo cờ bạc #{n}',
    edu_more: 'Xem thêm',
    edu_less: 'Thu gọn',
    edu_next_tip: 'Xem thẻ khác',
    edu_close: 'Đóng',
    edu_source: 'Nguồn: {source}',
    toolbar_title_default: 'AwareNet',
    toolbar_title_pending: 'AwareNet: nhấp để bật tính năng dịch trên thiết bị (cần thiết để kiểm tra một số trang)',

    popup_h1: 'Dịch trên thiết bị',
    popup_intro:
      'Các trang không sử dụng tiếng Anh sẽ được dịch ngay trên thiết bị trước khi được kiểm tra nội dung liên quan đến cờ bạc. Trình dịch tích hợp của Chrome chỉ có thể tải mô hình dịch sau lần nhấp đầu tiên của bạn, vì vậy hãy nhấp vào nút bên dưới để bật tính năng này.',
    popup_pending_intro: 'Các tính năng cần bật để kiểm tra những trang bạn vừa truy cập:',
    popup_item_lang_detector: 'Nhận diện ngôn ngữ',
    popup_item_translator: '{lang} → Tiếng Anh',
    popup_btn_enable_default: 'Bật dịch trên thiết bị',
    popup_btn_enable_count: 'Bật ({count})',
    popup_status_unsupported:
      'Phiên bản Chrome này chưa hỗ trợ API dịch tích hợp nên tiện ích sẽ không thể kiểm tra các trang không sử dụng tiếng Anh cho đến khi bạn cập nhật Chrome.',
    popup_status_checking_detector: 'Đang kiểm tra tính năng nhận diện ngôn ngữ…',
    popup_status_detector_progress: 'Nhận diện ngôn ngữ: {pct}%',
    popup_status_checking_translator: 'Đang kiểm tra trình dịch {label}…',
    popup_status_translator_progress: '{label}: {pct}%',
    popup_status_done: '✓ Đã sẵn sàng. Hãy tải lại các tab đang mở để sử dụng tính năng dịch trên thiết bị.',
    popup_status_error: 'Không thể bật tính năng dịch: {err}',

    popup_exposure_heading: '📊 Lịch sử cảnh báo',
    popup_exposure_empty: 'Chưa có trang nào bị cảnh báo.',
    popup_exposure_flagged_stat: '{count} cảnh báo',
    popup_exposure_ads_stat: '{count} quảng cáo đã được gỡ',
    popup_dismissed_heading: '🚫 Đã ẩn',
    popup_dismissed_empty: 'Bạn chưa ẩn mục nào.',
    popup_dismissed_undo: 'Hiện lại cảnh báo',
    popup_dismissed_translation_row: 'Nhắc bật tính năng dịch trên thiết bị',
    popup_dismissed_translation_undo: 'Hiện lại',
    popup_panel_dismiss: 'Ẩn mục này vì ngôn ngữ được nhận diện có thể không chính xác',

    welcome_done_heading: 'Mọi thứ đã sẵn sàng!',
    welcome_done_body: 'AwareNet đã sẵn sàng. Tab này sẽ tự động đóng.'
  }
};

function t(key, lang, vars) {
  const table = STRINGS[lang] || STRINGS[DEFAULT_UI_LANGUAGE];
  let str = table[key] != null ? table[key] : STRINGS[DEFAULT_UI_LANGUAGE][key] || key;
  if (vars) {
    for (const varName of Object.keys(vars)) {
      str = str.split(`{${varName}}`).join(vars[varName]);
    }
  }
  return str;
}

function displayLabel(internalLabel, lang) {
  const key = LABEL_DISPLAY_KEYS[internalLabel];
  return key ? t(key, lang) : internalLabel;
}