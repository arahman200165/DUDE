### Per class (mean over samples)

| Engine | Class | n | CER strict | WER strict | CER loose | WER loose | word recall | engine ms (mean) | process wall ms (median of reps, mean) |
|---|---|---|---|---|---|---|---|---|---|
| ocr | handwriting-font images (proxy) | 9 | 14.4% | 36.8% | 14.2% | 35.6% | 64.4% | 327 | 453 |
| ocr | low-res | 3 | 0.1% | 0.6% | 0.1% | 0.3% | 99.7% | 927 | 1051 |
| ocr | photographed | 4 | 25.2% | 37.5% | 23.6% | 30.6% | 69.6% | 1091 | 1214 |
| ocr | printed (300 DPI) | 6 | 0.0% | 0.2% | 0.0% | 0.0% | 100.0% | 1953 | 2079 |
| ocr | stroke sets rendered to PNG then OCR | 12 | 13.6% | 43.8% | 12.3% | 39.8% | 66.2% | 294 | 423 |

### Per sample

| Engine | Sample | CER strict | WER strict | CER loose | WER loose | engine ms | wall ms |
|---|---|---|---|---|---|---|---|
| ocr | hwimg-caveat-1 | 3.5% | 11.1% | 3.7% | 11.1% | 296 | 420 |
| ocr | hwimg-caveat-2 | 5.4% | 21.1% | 4.3% | 21.1% | 335 | 463 |
| ocr | hwimg-caveat-3 | 3.2% | 16.7% | 3.2% | 16.7% | 326 | 447 |
| ocr | hwimg-homemadeapple-1 | 36.2% | 88.9% | 34.4% | 88.9% | 321 | 452 |
| ocr | hwimg-homemadeapple-2 | 36.0% | 72.2% | 36.8% | 72.2% | 329 | 447 |
| ocr | hwimg-homemadeapple-3 | 35.3% | 72.2% | 35.4% | 72.2% | 359 | 496 |
| ocr | hwimg-indieflower-1 | 2.2% | 10.5% | 1.1% | 5.3% | 320 | 448 |
| ocr | hwimg-indieflower-2 | 2.1% | 11.1% | 2.2% | 11.1% | 334 | 454 |
| ocr | hwimg-indieflower-3 | 5.6% | 27.8% | 6.9% | 22.2% | 325 | 451 |
| ocr | lowres-100dpi-times | 0.2% | 0.9% | 0.2% | 0.9% | 785 | 910 |
| ocr | lowres-150dpi-arial | 0.0% | 0.0% | 0.0% | 0.0% | 1304 | 1427 |
| ocr | lowres-72dpi-georgia | 0.2% | 0.9% | 0.0% | 0.0% | 694 | 816 |
| ocr | photo-a-mild | 1.6% | 8.3% | 0.5% | 2.7% | 1375 | 1498 |
| ocr | photo-b-moderate | 5.8% | 21.5% | 4.0% | 14.4% | 1174 | 1295 |
| ocr | photo-c-rough | 88.5% | 96.2% | 87.8% | 96.2% | 526 | 645 |
| ocr | photo-d-skew5 | 5.1% | 24.1% | 2.3% | 9.2% | 1289 | 1418 |
| ocr | printed-arial-11pt | 0.0% | 0.0% | 0.0% | 0.0% | 1936 | 2066 |
| ocr | printed-calibri-9pt | 0.0% | 0.0% | 0.0% | 0.0% | 1730 | 1854 |
| ocr | printed-courier-10pt | 0.0% | 0.0% | 0.0% | 0.0% | 2512 | 2642 |
| ocr | printed-georgia-14pt | 0.0% | 0.0% | 0.0% | 0.0% | 1811 | 1932 |
| ocr | printed-times-11pt | 0.0% | 0.0% | 0.0% | 0.0% | 1693 | 1818 |
| ocr | printed-verdana-11pt | 0.2% | 0.9% | 0.0% | 0.0% | 2034 | 2160 |
| ocr | strokepng-cursive-multiline | 4.0% | 15.8% | 4.0% | 15.8% | 395 | 520 |
| ocr | strokepng-cursive-sentence | 32.0% | 100.0% | 24.0% | 70.0% | 363 | 531 |
| ocr | strokepng-cursive-words | 23.5% | 62.5% | 23.5% | 62.5% | 267 | 393 |
| ocr | strokepng-futural-multiline | 0.0% | 0.0% | 0.0% | 0.0% | 383 | 505 |
| ocr | strokepng-futural-sentence | 3.3% | 14.3% | 3.3% | 14.3% | 190 | 308 |
| ocr | strokepng-futural-words | 0.0% | 0.0% | 0.0% | 0.0% | 282 | 417 |
| ocr | strokepng-scriptc-multiline | 3.0% | 10.5% | 3.0% | 10.5% | 365 | 498 |
| ocr | strokepng-scriptc-sentence | 14.6% | 75.0% | 12.5% | 62.5% | 239 | 358 |
| ocr | strokepng-scriptc-words | 17.6% | 62.5% | 17.6% | 62.5% | 236 | 362 |
| ocr | strokepng-scripts-multiline | 9.0% | 36.8% | 8.0% | 31.6% | 358 | 477 |
| ocr | strokepng-scripts-sentence | 26.7% | 85.7% | 26.7% | 85.7% | 175 | 311 |
| ocr | strokepng-scripts-words | 29.4% | 62.5% | 25.5% | 62.5% | 275 | 394 |
