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

## Chạy nền & khôi phục phiên dịch

- Việc dịch chạy trong **Web Worker** nên chuyển tab, thu nhỏ cửa sổ hoặc khoá màn hình, dịch vẫn tiếp tục; màn hình được giữ sáng (Wake Lock) trong lúc dịch, và có thông báo khi dịch xong nếu tab đang ẩn.
- Tệp gốc, tiến trình và kết quả được **lưu tự động vào IndexedDB** trên máy. Đóng hẳn tab trình duyệt sẽ dừng JavaScript (giới hạn của trình duyệt — không web nào chạy tiếp được khi tab đã đóng hẳn), nhưng **mở lại trang sẽ tự khôi phục tệp/kết quả và tự chạy tiếp** phiên đang dở, không cần chọn lại file hay bấm bắt đầu.
- Bộ nhớ đệm bản dịch (đoạn đã dịch) cũng được lưu nên khi chạy tiếp, các đoạn đã dịch trước đó không bị dịch lại.
- Mật khẩu PDF và API key không lưu vào bản lưu này (chỉ giữ trong bộ nhớ phiên; key chỉ lưu khi bật “Ghi nhớ key”). PDF có mật khẩu cần nhập lại mật khẩu sau khi mở lại trang.
- Nút **“Bỏ bản lưu”** trong thanh thông báo để xoá dữ liệu đã lưu trên máy này.
- Safari chạy dịch trên luồng chính (không dùng Worker) để ổn định; các trình duyệt khác dùng Worker, tự dự phòng về luồng chính nếu Worker không khởi động được.

## Chạy trên máy
```bash
npm ci
npm run dev
```
