import React from "react";
import { LANGUAGES } from "../../../shared/i18n";
import { changeLanguage, savedLanguageChoice, t, type LanguageChoice } from "../../lib/i18n";

// 이 기기에서 쓸 화면 언어를 고르는 카드(#280). 언어 이름은 그 언어로 적어 잘못 골라도 되돌릴 수 있다.
export function LanguageCard(): React.ReactElement {
  return <article className="card">
    <div className="card-top"><span>{t("언어")}</span></div>
    <label className="settings-field">{t("화면 언어")}
      <select value={savedLanguageChoice()} onChange={(event) => changeLanguage(event.target.value as LanguageChoice)}>
        <option value="auto">{t("브라우저 언어 따르기")}</option>
        {LANGUAGES.map(({ id, name }) => <option key={id} value={id} lang={id}>{name}</option>)}
      </select>
    </label>
    <p className="muted idle-note">{t("이 기기에만 적용됩니다. AI가 답하는 언어는 바뀌지 않습니다.")}</p>
  </article>;
}
