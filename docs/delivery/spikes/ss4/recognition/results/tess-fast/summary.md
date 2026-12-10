### Per class (mean over samples)

| Engine | Class | n | CER strict | WER strict | CER loose | WER loose | word recall | engine ms (mean) | process wall ms (median of reps, mean) |
|---|---|---|---|---|---|---|---|---|---|
| ocr | handwriting-font images (proxy) | 9 | 10.0% | 28.8% | 10.0% | 28.3% | 72.4% | 248 | 394 |
| ocr | low-res | 3 | 0.1% | 0.6% | 0.0% | 0.0% | 100.0% | 412 | 528 |
| ocr | photographed | 4 | 24.8% | 39.1% | 22.8% | 30.9% | 69.8% | 644 | 787 |
| ocr | printed (300 DPI) | 6 | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% | 1042 | 1171 |
| ocr | stroke sets rendered to PNG then OCR | 12 | 11.0% | 34.2% | 10.7% | 33.4% | 70.6% | 212 | 341 |

### Per sample

| Engine | Sample | CER strict | WER strict | CER loose | WER loose | engine ms | wall ms |
|---|---|---|---|---|---|---|---|
| ocr | hwimg-caveat-1 | 1.2% | 5.6% | 1.2% | 5.6% | 233 | 369 |
| ocr | hwimg-caveat-2 | 3.2% | 15.8% | 3.3% | 15.8% | 260 | 394 |
| ocr | hwimg-caveat-3 | 1.1% | 5.6% | 1.1% | 5.6% | 304 | 514 |
| ocr | hwimg-homemadeapple-1 | 19.1% | 66.7% | 19.4% | 66.7% | 245 | 399 |
| ocr | hwimg-homemadeapple-2 | 23.6% | 61.1% | 21.8% | 61.1% | 229 | 362 |
| ocr | hwimg-homemadeapple-3 | 34.1% | 61.1% | 35.4% | 61.1% | 218 | 355 |
| ocr | hwimg-indieflower-1 | 2.2% | 10.5% | 1.1% | 5.3% | 245 | 371 |
| ocr | hwimg-indieflower-2 | 2.1% | 11.1% | 2.2% | 11.1% | 254 | 394 |
| ocr | hwimg-indieflower-3 | 3.4% | 22.2% | 4.6% | 22.2% | 243 | 388 |
| ocr | lowres-100dpi-times | 0.3% | 1.9% | 0.0% | 0.0% | 344 | 463 |
| ocr | lowres-150dpi-arial | 0.0% | 0.0% | 0.0% | 0.0% | 551 | 660 |
| ocr | lowres-72dpi-georgia | 0.0% | 0.0% | 0.0% | 0.0% | 341 | 462 |
| ocr | photo-a-mild | 2.3% | 11.9% | 0.8% | 3.6% | 686 | 819 |
| ocr | photo-b-moderate | 4.6% | 18.7% | 3.4% | 12.6% | 642 | 774 |
| ocr | photo-c-rough | 85.2% | 98.1% | 84.4% | 98.1% | 423 | 557 |
| ocr | photo-d-skew5 | 7.1% | 27.8% | 2.5% | 9.2% | 826 | 998 |
| ocr | printed-arial-11pt | 0.0% | 0.0% | 0.0% | 0.0% | 1048 | 1171 |
| ocr | printed-calibri-9pt | 0.0% | 0.0% | 0.0% | 0.0% | 979 | 1117 |
| ocr | printed-courier-10pt | 0.0% | 0.0% | 0.0% | 0.0% | 1125 | 1261 |
| ocr | printed-georgia-14pt | 0.0% | 0.0% | 0.0% | 0.0% | 1036 | 1152 |
| ocr | printed-times-11pt | 0.0% | 0.0% | 0.0% | 0.0% | 979 | 1105 |
| ocr | printed-verdana-11pt | 0.0% | 0.0% | 0.0% | 0.0% | 1088 | 1222 |
| ocr | strokepng-cursive-multiline | 9.0% | 31.6% | 9.0% | 31.6% | 302 | 435 |
| ocr | strokepng-cursive-sentence | 22.0% | 80.0% | 20.0% | 70.0% | 188 | 338 |
| ocr | strokepng-cursive-words | 7.8% | 25.0% | 7.8% | 25.0% | 172 | 283 |
| ocr | strokepng-futural-multiline | 0.0% | 0.0% | 0.0% | 0.0% | 301 | 433 |
| ocr | strokepng-futural-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 137 | 267 |
| ocr | strokepng-futural-words | 0.0% | 0.0% | 0.0% | 0.0% | 196 | 334 |
| ocr | strokepng-scriptc-multiline | 11.0% | 26.3% | 11.0% | 26.3% | 285 | 405 |
| ocr | strokepng-scriptc-sentence | 27.1% | 87.5% | 25.0% | 87.5% | 190 | 320 |
| ocr | strokepng-scriptc-words | 17.6% | 62.5% | 17.6% | 62.5% | 176 | 300 |
| ocr | strokepng-scripts-multiline | 9.0% | 21.1% | 9.0% | 21.1% | 285 | 403 |
| ocr | strokepng-scripts-sentence | 3.3% | 14.3% | 3.3% | 14.3% | 132 | 260 |
| ocr | strokepng-scripts-words | 25.5% | 62.5% | 25.5% | 62.5% | 179 | 312 |
