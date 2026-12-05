import { useMemo } from "react";
import { ApiClientError } from "../../frontend/api";
import { ErrorPresentation, createLocalizedErrorCopyResolver, toErrorViewModel } from "../../frontend/errors";
import { useUserPreferences } from "../../frontend/preferences/context";
import { createLocalization, type LocalizationPreferences } from "../../shared/localization";

const catalogs = {
  "ja-JP": {
    "table.purpose": "申請内容",
    "table.status": "状態",
    "table.start_date": "開始日",
    "table.updated_at": "更新日",
    "table.id": "識別番号",
    "table.editor_start": "出張の初日",
    "table.title": "出張申請テーブル（本人専用）",
    "table.refresh": "一覧を再取得",
    "table.description": "現在の本人が提出した出張申請だけをサーバーで絞り込みます。総件数は未取得です。",
    "table.status_control": "出張テーブル状態",
    "table.all": "すべて",
    "table.draft": "下書き",
    "table.submitting": "提出中",
    "table.submitted": "提出済み",
    "table.sort": "並び替え",
    "table.sort_control": "出張テーブルソート",
    "table.updated_sort": "更新日時",
    "table.direction": "方向",
    "table.direction_control": "出張テーブルソート方向",
    "table.desc": "降順",
    "table.asc": "昇順",
    "table.page_size": "ページ件数",
    "table.page_size_control": "出張テーブルページ件数",
    "table.count": "{count}件",
    "table.density": "表示密度",
    "table.density_control": "出張テーブル表示密度",
    "table.comfortable": "ゆったり",
    "table.compact": "コンパクト",
    "table.columns": "列の表示・順序・幅",
    "table.left": "{label}を左へ",
    "table.right": "{label}を右へ",
    "table.width": "幅",
    "table.width_control": "{label}の幅",
    "table.save_pref": "表示設定を保存",
    "table.loading": "一覧を読み込んでいます…",
    "table.load_error": "申請一覧を取得できません。0件とは限りません。",
    "table.empty": "この検索条件に一致する申請はありません。",
    "table.scroll": "出張申請一覧のスクロール領域",
    "table.first": "先頭へ戻る",
    "table.next": "次のページ",
    "table.page_count": "このページは{count}件・総件数は表示しません。",
    "table.saved_views": "保存ビュー",
    "table.personal_views": "個人用保存ビュー",
    "table.saved_error": "保存ビューを取得できません。設定の確認が必要です。",
    "table.select_view": "保存ビューを選択",
    "table.unselected": "未選択",
    "table.migration_option": "更新が必要な保存ビュー ({id})",
    "table.view_name": "ビュー名",
    "table.view_name_control": "保存ビュー名",
    "table.create": "新規保存",
    "table.update": "更新",
    "table.delete": "削除",
    "table.default_name": "未処理の申請",
    "table.pref_saved": "一覧の表示設定を保存しました",
    "table.pref_failed": "設定保存に失敗しました",
    "table.saved_load_failed": "保存済み設定を取得できません。0件とは限りません。",
    "table.select_to_edit": "変更する保存ビューを選択してください",
    "table.view_updated": "保存ビューを更新しました",
    "table.view_created": "保存ビューを登録しました",
    "table.view_failed": "保存ビューを変更できませんでした",
    "table.view_deleted": "保存ビューを削除しました",
    "table.delete_failed": "削除できませんでした",
    "table.migration_required": "この保存ビューは更新が必要です。古い条件は適用せず、現在の設定で更新するか削除してください。",
    "table.migration_invalid": "この保存ビューは列や条件が変更されたため更新が必要です",
    "table.view_applied": "保存ビューを適用しました。画面で変更した設定は保存操作まで未確定です。",
    "table.error_conflict": "別の操作で設定が更新されました。再読み込みしてください。",
    "table.error_forbidden": "この設定を操作する権限がありません。",
    "table.error_http": "一覧・保存ビューを取得または保存できませんでした（HTTP {status}）",
    "table.invalid_time": "日時を表示できません",
    "reference.title": "表示言語のサンプル",
    "reference.description": "設定を変更しても、現在のページ・ログイン・入力途中の申請は保持されます。",
    "reference.language": "表示言語",
    "reference.save": "言語設定を保存",
    "reference.saved": "保存しました",
    "reference.pending": "保存前の表示を確認中",
    "reference.loading": "設定を読み込み中",
    "reference.failed": "設定を保存できません。状態を確認してください。",
    "reference.example": "日本語表示",
    "reference.home_greeting": "おはようございます、{name}さん",
    "reference.home_lead": "仕事の入口を、ひとつに。今日やることから始めましょう。",
    "reference.date": "日時",
    "reference.number": "数値",
    "reference.money": "金額",
    "reference.error": "入力エラー表示例（実際の申請エラーではありません）",
    "error.validation.title": "入力内容を確認",
    "error.validation.message": "修正が必要な項目があります。",
    "error.validation.field": "この値を確認してください。",
    "error.code.validation_failed": "入力内容を確認してください。",
    "error.action.retry": "再試行",
    "error.action.refresh": "更新",
    "error.action.reauthenticate": "ログイン",
    "error.request_id": "リクエストID: {id}",
  },
  "en-US": {
    "table.purpose": "Request details",
    "table.status": "Status",
    "table.start_date": "Start date",
    "table.updated_at": "Updated at",
    "table.id": "Identifier",
    "table.editor_start": "First travel day",
    "table.title": "Travel request table (personal)",
    "table.refresh": "Refresh table",
    "table.description": "The server restricts this table to your travel requests. Total count is not available.",
    "table.status_control": "Travel table status",
    "table.all": "All",
    "table.draft": "Draft",
    "table.submitting": "Submitting",
    "table.submitted": "Submitted",
    "table.sort": "Sort",
    "table.sort_control": "Travel table sort",
    "table.updated_sort": "Updated time",
    "table.direction": "Direction",
    "table.direction_control": "Travel table sort direction",
    "table.desc": "Descending",
    "table.asc": "Ascending",
    "table.page_size": "Page size",
    "table.page_size_control": "Travel table page size",
    "table.count": "{count} items",
    "table.density": "Density",
    "table.density_control": "Travel table density",
    "table.comfortable": "Comfortable",
    "table.compact": "Compact",
    "table.columns": "Column visibility, order and width",
    "table.left": "Move {label} left",
    "table.right": "Move {label} right",
    "table.width": "Width",
    "table.width_control": "Width of {label}",
    "table.save_pref": "Save display settings",
    "table.loading": "Loading table…",
    "table.load_error": "Unable to load requests. This does not mean there are zero requests.",
    "table.empty": "No requests match these criteria.",
    "table.scroll": "Travel request table scroll area",
    "table.first": "Return to first page",
    "table.next": "Next page",
    "table.page_count": "{count} items on this page; total count is not displayed.",
    "table.saved_views": "Saved views",
    "table.personal_views": "Personal saved views",
    "table.saved_error": "Unable to load saved views. Check your settings.",
    "table.select_view": "Select saved view",
    "table.unselected": "Not selected",
    "table.migration_option": "Saved view needs updating ({id})",
    "table.view_name": "View name",
    "table.view_name_control": "Saved view name",
    "table.create": "Save new",
    "table.update": "Update",
    "table.delete": "Delete",
    "table.default_name": "Pending requests",
    "table.pref_saved": "Display settings saved",
    "table.pref_failed": "Unable to save settings",
    "table.saved_load_failed": "Unable to load saved settings. This does not mean there are zero saved views.",
    "table.select_to_edit": "Select a saved view to update",
    "table.view_updated": "Saved view updated",
    "table.view_created": "Saved view registered",
    "table.view_failed": "Unable to change saved view",
    "table.view_deleted": "Saved view deleted",
    "table.delete_failed": "Unable to delete",
    "table.migration_required": "This saved view needs updating. Old criteria were not applied. Update it using current settings or delete it.",
    "table.migration_invalid": "This saved view needs updating because columns or criteria changed.",
    "table.view_applied": "Saved view applied. Changes remain unsaved until you save them.",
    "table.error_conflict": "Settings were changed by another operation. Reload and try again.",
    "table.error_forbidden": "You do not have permission to change these settings.",
    "table.error_http": "Unable to load or save the table or saved views (HTTP {status}).",
    "table.invalid_time": "Date and time unavailable",
    "reference.title": "Localization example",
    "reference.description": "Changing language keeps your route, session and unfinished request form.",
    "reference.language": "Display language",
    "reference.save": "Save language preference",
    "reference.saved": "Saved",
    "reference.pending": "Previewing unsaved preference",
    "reference.loading": "Loading preferences",
    "reference.failed": "Unable to save. Check your current preference status.",
    "reference.example": "English display",
    "reference.home_greeting": "Good morning, {name}",
    "reference.home_lead": "One place to start your work. Let’s begin with today’s tasks.",
    "reference.date": "Date and time",
    "reference.number": "Number",
    "reference.money": "Amount",
    "reference.error": "Validation example (not a real request error)",
    "error.validation.title": "Check entered values",
    "error.validation.message": "Some fields need attention.",
    "error.validation.field": "Check this value.",
    "error.code.validation_failed": "Check your input.",
    "error.action.retry": "Try again",
    "error.action.refresh": "Refresh",
    "error.action.reauthenticate": "Sign in",
    "error.request_id": "Request ID: {id}",
  },
} as const;

export const createWorkhubReferenceLocalization = (preferences: LocalizationPreferences) =>
  createLocalization({ preferences, catalogs, fallbackLocale: "ja-JP" });

/** Local fixture only: no network call and no form mutation. */
const referenceError = new ApiClientError("http", "private implementation detail", {
  status: 422,
  apiError: {
    error: { code: "validation_failed", message: "private backend message",
      issues: [{ path: "email", code: "required", message: "private validation detail" }] },
    requestId: "reference-only",
  },
});

export const LocalizationReferencePreview = ({ preferences }: { readonly preferences: LocalizationPreferences }) => {
  const l10n = useMemo(() => createWorkhubReferenceLocalization(preferences), [preferences.locale, preferences.timezone]);
  const model = useMemo(() => toErrorViewModel(referenceError, createLocalizedErrorCopyResolver(l10n)), [l10n]);
  return <div lang={preferences.locale} data-localization-reference-content="true">
    <p>{l10n.t("reference.example")}</p>
    <dl>
      <dt>{l10n.t("reference.date")}</dt><dd>{l10n.formatDateTime("2026-10-31T12:00:00Z", { dateStyle: "medium", timeStyle: "short" })}</dd>
      <dt>{l10n.t("reference.number")}</dt><dd>{l10n.formatNumber(12345.67, { minimumFractionDigits: 2 })}</dd>
      <dt>{l10n.t("reference.money")}</dt><dd>{l10n.formatCurrency(1234, "JPY")}</dd>
    </dl>
    <details>
      <summary>{l10n.t("reference.error")}</summary>
      <ErrorPresentation error={model} localization={l10n} />
    </details>
  </div>;
};

/** Embedded in WORKHUB rather than a separate app, preserving ancestor form state and auth. */
export default function LocalizationReferencePanel() {
  const { resolved, setPreview, savePreview, previewActive, loadStatus, saveStatus } = useUserPreferences();
  const l10n = useMemo(() => createWorkhubReferenceLocalization(resolved), [resolved.locale, resolved.timezone]);
  const ready = loadStatus === "ready";
  return <section id="workhub-locale-reference" aria-labelledby="workhub-locale-reference-title" className="workhub-card" lang={resolved.locale}>
    <h2 id="workhub-locale-reference-title">{l10n.t("reference.title")}</h2>
    <p>{l10n.t("reference.description")}</p>
    <label htmlFor="workhub-language-choice">{l10n.t("reference.language")}</label>
    <select id="workhub-language-choice" value={resolved.locale} disabled={!ready || saveStatus === "saving"}
      onChange={(event) => setPreview("locale", event.target.value)}>
      <option value="ja-JP">日本語</option>
      <option value="en-US">English</option>
    </select>
    <button type="button" className="workhub-secondary-button"
      disabled={!ready || !previewActive || saveStatus === "saving"}
      onClick={() => void savePreview()}>{l10n.t("reference.save")}</button>
    <p role="status" aria-live="polite">
      {!ready ? l10n.t("reference.loading") :
        saveStatus === "conflict" || saveStatus === "error" ? l10n.t("reference.failed") :
        previewActive ? l10n.t("reference.pending") :
        saveStatus === "saved" ? l10n.t("reference.saved") : ""}
    </p>
    <LocalizationReferencePreview preferences={resolved} />
  </section>;
}
