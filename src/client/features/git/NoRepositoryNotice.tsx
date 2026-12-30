import React from "react";
import { t } from "../../lib/i18n";

// Git 저장소가 아닌 프로젝트에서 브랜치·커밋 대신 보여 주는 안내(#160).
export function NoRepositoryNotice(): React.JSX.Element {
  return <section className="git-box"><p className="muted">{t("Git 저장소가 아닌 프로젝트입니다.")}</p></section>;
}
