// 이름만으로 키나 로그인 정보로 보이는 파일. 파일 화면·diff·산출물·사본이 함께 쓴다.
const SECRET_FILES = ["google-services.json", "credentials*.json", "service-account*.json", "*firebase-adminsdk*.json", "client_secret*.json", "secret.json", "secret.yml", "secret.yaml", "secrets.json", "secrets.yml", "secrets.yaml", "secrets.toml", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "*.key", "*.p8", "*.pem", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.ppk", "*.kdbx", "*.env", "*.tfvars", "*.tfvars.json", "*.tfstate", "*.tfstate.*", ".pypirc"];
// 다른 컴퓨터나 확인용 폴더로 보내는 사본에서 더 빼는 것. 커밋하지 않은 로컬 자료다. 이름으로 다 가릴 수는 없어 검사 창에서 보낼 파일을 보여 주고 고르게 한다.
const LOCAL_FILES = [".env*", ".npmrc", ".netrc", ".pgpass", ".git-credentials", ".htpasswd", ".ssh/**", ".aws/**", ".gnupg/**", ".docker/**", ".kube/**", ".envs/**", ".terraform/**", "id_rsa*", "id_ed25519*", "id_ecdsa*", "id_dsa*", "*.db", "*.sqlite", "*.sqlite3", "*.db[-.]*", "*.sqlite[-.]*", "*.sqlite3[-.]*", "*.dump", "*dump*.sql", "*backup*.sql", ".claude/settings.local.json", "claude.local.md", "agents.override.md"];

const SECRET_FILE = new RegExp(`^(?:${SECRET_FILES.map((glob) => glob.replaceAll(".", "\\.").replaceAll("*", ".*")).join("|")})$`, "i");

export function isSecretFileName(name: string): boolean {
  return SECRET_FILE.test(name.trim());
}

// 사본을 만들 때 git add에 넘길 제외 목록. 이미 커밋된 파일은 커밋된 내용 그대로 남는다.
export const SNAPSHOT_EXCLUDES = [...SECRET_FILES, ...LOCAL_FILES].map((glob) => `:(top,exclude,glob,icase)**/${glob}`);
