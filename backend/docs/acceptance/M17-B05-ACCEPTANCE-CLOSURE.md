# NexusMed — M17 B05 Acceptance Closure Report

**Tanggal:** 30 November 2026  
**Branch:** `fix/m17-staging-runtime-boundary`  
**Baseline commit:** `85c6183`  
**Status:** CLOSED — Focused Isolated Acceptance

## 1. Ringkasan

Milestone B05 memverifikasi keamanan dan konsistensi siklus rujukan NexusMed, mencakup HTTP lifecycle, durable admission, TxID ownership, duplicate submission prevention, crash recovery, authorization, integrity verification, serta mekanisme journal dan finality evidence.

Pengujian dilakukan pada lingkungan terisolasi menggunakan SQLite sintetis, Express HTTP route, mock Fabric, mock MinIO, dan child process Node.js.

## 2. Hasil Pengujian

| Kelompok Pengujian | Hasil |
|---|---|
| M17 HTTP Acceptance | 31/31 PASS |
| E2EE dan Envelope Security | 74/74 PASS |
| Fabric Journal Safety | 32/32 PASS |
| Finality dan Reconciliation | 38/38 PASS |
| **Total** | **175/175 PASS** |

Sebanyak 25 file test berhasil dijalankan dengan 0 failure, 0 skipped, dan exit code 0.

## 3. Evidence Utama

- `449c331` — HTTP referral lifecycle E2E.
- `f248174` — Durable ownership pada uncertain submission.
- `5f03ca2` — Cross-process submission recovery.
- `ac64b3b` — HTTP file-backed restart recovery.
- `406a7f2` — Receiver authorization dan integrity verification.
- `afbe187` — Penyesuaian fixture Gateway Adapter.
- `85c6183` — Regression manifest yang reproducible.

Pengujian dapat dijalankan ulang menggunakan:

`./scripts/m17-b05-regression.sh`

## 4. Temuan Keamanan

Pengujian memverifikasi bahwa submission yang tidak pasti tidak otomatis diulang, TxID ownership tetap tersimpan pada skenario recovery yang diuji, dan referral pending tidak dianggap committed.

Sistem juga menolak akses penerima yang tidak berwenang, perubahan ciphertext, serta ketidaksesuaian hash ledger pada fixture sintetis.

## 5. Keterbatasan

- Real Fabric Gateway submission dan live finality tidak dibuktikan oleh B05.
- Persistensi ciphertext MinIO asli lintas restart belum diuji.
- Verified GET B05 menggunakan fixture v1; HTTP E2EE v2 lengkap masih memerlukan acceptance tersendiri.
- Historical HTTP compatibility probe sebelumnya menghasilkan 18/41 PASS dan 23/41 FAIL.
- Crash recovery belum diuji terhadap seluruh titik kegagalan atau power loss.
- Hasil isolated acceptance bukan bukti kesiapan produksi ataupun validasi klinis.

## 6. Keputusan Closure

**B05 Focused Isolated Acceptance dinyatakan CLOSED / PASS**, berdasarkan 175 pengujian yang lulus dan regression manifest yang telah committed.

Milestone M17 secara keseluruhan tetap berjalan. Pengujian integrasi infrastruktur nyata, kompatibilitas historis, serta evaluasi kebutuhan dan penerimaan pengguna tetap menjadi pekerjaan terpisah.