// 文件名是书架、历史和检索结果的共同标识。PDF 的 Title 字段可能乱码，
// 也可能只是扫描软件或排版源文件的名称。保留文件名中的卷号、标点和空格。
export function displayTitle(fileName: string): string {
  const stem = fileName.replace(/\.(?:pdf|txt|md)$/i, "");
  if (stem.trim()) return stem;
  return fileName.trim() || "未命名文献";
}
