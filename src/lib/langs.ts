/** Danh sách ngôn ngữ dùng chung cho giao diện và bộ máy dịch. */
export const LANGS = [
  { label: "Tiếng Việt", value: "Vietnamese (Tiếng Việt)", code: "vi", script: "latin" },
  { label: "Tiếng Anh", value: "English", code: "en", script: "latin" },
  { label: "Tiếng Trung (giản thể)", value: "Simplified Chinese", code: "zh", script: "sc" },
  { label: "Tiếng Nhật", value: "Japanese", code: "ja", script: "jp" },
  { label: "Tiếng Hàn", value: "Korean", code: "ko", script: "kr" },
  { label: "Tiếng Pháp", value: "French", code: "fr", script: "latin" },
  { label: "Tiếng Đức", value: "German", code: "de", script: "latin" },
  { label: "Tiếng Tây Ban Nha", value: "Spanish", code: "es", script: "latin" },
  { label: "Tiếng Bồ Đào Nha", value: "Portuguese", code: "pt", script: "latin" },
  { label: "Tiếng Ý", value: "Italian", code: "it", script: "latin" },
  { label: "Tiếng Nga", value: "Russian", code: "ru", script: "latin" },
  { label: "Tiếng Indonesia", value: "Indonesian", code: "id", script: "latin" },
  { label: "Tiếng Thái", value: "Thai", code: "th", script: "thai" },
] as const;

export const ALL_CODES: string[] = LANGS.map((l) => l.code);

export const labelForCode = (code: string) => LANGS.find((l) => l.code === code)?.value ?? code;
