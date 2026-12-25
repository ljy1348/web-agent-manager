// PowerShell의 -EncodedCommand에 넣을 수 있게 바꾼다. 따옴표나 한글이 명령줄에서 깨지지 않는다.
export const encodePowerShell = (script: string): string => Buffer.from(script, "utf16le").toString("base64");
