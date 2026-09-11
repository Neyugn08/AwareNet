// i18n.js — shared UI-facing string table for the extension's chosen
// display language (welcome.html's post-choice confirmation, popup.js,
// content.js's badges, background.js's toolbar tooltip). Loaded into
// several separate execution contexts that can't share ES modules
// (content scripts, the background service worker via importScripts(),
// and each extension page via a <script> tag before its own script) —
// this file defines one global STRINGS/t()/displayLabel() set each of
// them uses directly.
//
// Deliberately NOT used for developer-facing console.log/console.warn
// diagnostics anywhere in the extension — those stay English regardless
// of the user's chosen display language, since they're read by whoever
// is debugging the extension (via this project's own improvements.txt/
// changes.txt, which quote exact log text) rather than by an ordinary
// end user, and translating hundreds of interpolated debug strings would
// make that cross-referencing break for no real user-facing benefit.
//
// Also NOT used for offscreen.js's CANDIDATE_LABELS/NEUTRAL_LABEL — those
// are sent to the zero-shot classifier itself as English hypothesis
// text, and the model's behavior is tuned against these exact phrases;
// translating them would change what's actually being asked of the
// model, not just how a result is displayed. displayLabel() below is the
// separate, display-only translation layer for those two label strings.

const UI_LANGUAGE_STORAGE_KEY = 'uiLanguage';
const DEFAULT_UI_LANGUAGE = 'vi'; // matches this extension's original all-Vietnamese default, so an existing install that never saw the welcome flow (installed before this feature shipped) sees no behavior change.

// Maps each internal, English, MODEL-FACING label to a STRINGS key —
// kept separate from STRINGS itself so the classifier-facing text and
// the user-facing display text can never accidentally be conflated.
const LABEL_DISPLAY_KEYS = {
  'an advertisement or promotion for online gambling': 'label_gambling_ad',
  'a social casino or free-coin casino-style game': 'label_social_casino'
};

const STRINGS = {
  en: {
    label_gambling_ad: 'an advertisement or promotion for online gambling',
    label_social_casino: 'a social casino or free-coin casino-style game',
    badge_ad_flagged: 'gambling-related ad detected — this page itself may not be a gambling site — {score}%',
    badge_content_flagged: '{label} — {score}%',
    badge_borderline: 'borderline — top: {score}% ({label}, low confidence)',
    badge_clean: 'no risk detected — top: {score}%',
    badge_untranslatable: ' ({countPhrase} need on-device translation to check — click the toolbar icon to enable)',
    badge_pooled: ' (this reading combined multiple short page fragments)',
    badge_dismiss: "Not gambling? Don't check this site again",
    toolbar_title_default: 'Digital Risk Awareness',
    toolbar_title_pending: 'Digital Risk Awareness — click to enable on-device translation (needed to classify some pages)',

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
    popup_dismissed_heading: '🚫 Dismissed sites',
    popup_dismissed_empty: "You haven't dismissed any sites.",
    popup_dismissed_undo: 'Show warnings again',

    welcome_done_heading: "You're all set!",
    welcome_done_body: 'Digital Risk Awareness is ready to go. This tab will close automatically.'
  },
  vi: {
    label_gambling_ad: 'quảng cáo hoặc khuyến mãi cờ bạc trực tuyến',
    label_social_casino: 'trò chơi casino xã hội hoặc casino đổi điểm miễn phí',
    badge_ad_flagged: 'Đã phát hiện quảng cáo liên quan đến cờ bạc — trang này có thể không phải là trang cờ bạc — {score}%',
    badge_content_flagged: '{label} — {score}%',
    badge_borderline: 'chưa rõ ràng — cao nhất: {score}% ({label}, độ tin cậy thấp)',
    badge_clean: 'không phát hiện rủi ro — cao nhất: {score}%',
    badge_untranslatable: ' ({countPhrase} cần dịch trên thiết bị để kiểm tra — nhấn vào biểu tượng trên thanh công cụ để bật)',
    badge_pooled: ' (kết quả này kết hợp nhiều đoạn văn bản ngắn trên trang)',
    badge_dismiss: 'Không phải cờ bạc? Ngừng kiểm tra trang này',
    toolbar_title_default: 'Digital Risk Awareness',
    toolbar_title_pending: 'Digital Risk Awareness — nhấn để bật dịch trên thiết bị (cần để kiểm tra một số trang)',

    popup_h1: 'Dịch ngay trên thiết bị',
    popup_intro:
      'Các trang không phải bằng tiếng Anh sẽ được dịch ngay trên thiết bị trước khi được quét để phát hiện nội dung liên quan đến cờ bạc. Trình dịch tích hợp của Chrome chỉ có thể tải mô hình lần đầu sau khi người dùng thực hiện một thao tác nhấp chuột. Vì vậy, hãy nhấn nút bên dưới để bật tính năng này.',
    popup_pending_intro: 'Cần thiết cho các trang bạn vừa truy cập:',
    popup_item_lang_detector: 'Nhận diện ngôn ngữ',
    popup_item_translator: '{lang} → Tiếng Anh',
    popup_btn_enable_default: 'Bật dịch trên thiết bị',
    popup_btn_enable_count: 'Bật ({count})',
    popup_status_unsupported:
      'Phiên bản Chrome này không hỗ trợ API dịch tích hợp — tiện ích sẽ không thể kiểm tra các trang không phải tiếng Anh cho đến khi bạn cập nhật Chrome.',
    popup_status_checking_detector: 'Đang kiểm tra bộ nhận diện ngôn ngữ…',
    popup_status_detector_progress: 'Bộ nhận diện ngôn ngữ: {pct}%',
    popup_status_checking_translator: 'Đang kiểm tra bộ dịch {label}…',
    popup_status_translator_progress: '{label}: {pct}%',
    popup_status_done: '✓ Đã sẵn sàng. Tải lại các tab đang mở để sử dụng tính năng dịch trên thiết bị.',
    popup_status_error: 'Không thể bật dịch: {err}',

    popup_exposure_heading: '📊 Nhật ký tiếp xúc',
    popup_exposure_empty: 'Chưa có trang nào bị gắn cờ.',
    popup_exposure_flagged_stat: '{count} lần gắn cờ',
    popup_exposure_ads_stat: '{count} quảng cáo đã gỡ',
    popup_dismissed_heading: '🚫 Trang đã bỏ qua',
    popup_dismissed_empty: 'Bạn chưa bỏ qua trang nào.',
    popup_dismissed_undo: 'Hiện cảnh báo lại',

    welcome_done_heading: 'Đã xong!',
    welcome_done_body: 'Digital Risk Awareness đã sẵn sàng. Tab này sẽ tự đóng.'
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
