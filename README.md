# AI Auto Clip Cutter

Starter website responsive untuk HP dan komputer. Gemini menganalisis video berdasarkan deskripsi, lalu FFmpeg memotong klip 15/20/30 detik.

## Prasyarat
- Akun Google AI/Gemini API dan API key.
- Akun hosting yang mendukung Docker (contoh: Render).
- Video milik sendiri atau video yang pengguna punya izin untuk edit.

## Jalankan lokal
1. Install Node.js 22.
2. Salin `.env.example` menjadi `.env`, lalu isi `GEMINI_API_KEY`.
3. Jalankan `npm install`.
4. Jalankan `npm start`.
5. Buka `http://localhost:3000`.

## Deploy online ke Render
1. Upload folder project ini ke repository GitHub.
2. Buat Web Service baru di Render dan hubungkan repository.
3. Pilih runtime Docker (Render akan membaca `Dockerfile`).
4. Tambahkan Environment Variable `GEMINI_API_KEY` di dashboard Render. Jangan masukkan key ke file HTML atau repository.
5. Deploy. Buka URL website yang diberikan Render.

`render.yaml` tersedia sebagai contoh konfigurasi. Untuk video besar atau penggunaan ramai, gunakan object storage persisten (S3/R2/GCS) dan antrean pekerjaan. Disk sementara pada hosting dapat hilang saat restart/deploy; hasil klip pada starter ini disimpan sementara hingga 6 jam dan tidak cocok untuk produksi skala besar.

## Catatan teknis
- Model default: `gemini-3.5-flash-lite`; bisa diubah lewat `GEMINI_MODEL`.
- Gemini mengembalikan timestamp momen. FFmpeg melakukan pemotongan sesungguhnya.
- API key hanya berada di backend.
- Batasi ukuran upload melalui `MAX_FILE_MB`.
- Untuk produksi: tambahkan autentikasi, rate limit, batas biaya, antrean job, penyimpanan permanen, dan kebijakan penghapusan file.
