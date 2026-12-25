# PDF Lingua – Dịch PDF giữ nguyên bố cục

Web tĩnh chạy trên GitHub Pages: https://longcaotien.github.io/dich/

## Bộ máy dịch
| Lựa chọn | Cần API | Ghi chú |
| --- | --- | --- |
| Trình dịch Chrome/Edge | Không | Nhanh nhất; Chrome 138+, Edge 148+ |
| OPUS-MT ([Transformers.js](https://github.com/huggingface/transformers.js)) | Không | ~100 MB mỗi chiều; nhẹ nhưng kém chính xác hơn M2M-100 |
| M2M-100 (Transformers.js) | Không | ~630 MB; đủ 13 ngôn ngữ; mặc định khi trình duyệt không có trình dịch |
| API tương thích OpenAI | Có | Hỗ trợ thuật ngữ riêng |

Mô hình được tải từ Hugging Face ở lần dùng đầu rồi lưu đệm trong trình duyệt.

## Chạy trên máy
```bash
npm ci
npm run dev
```
