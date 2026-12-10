### Per class (mean over samples)

| Engine | Class | n | CER strict | WER strict | CER loose | WER loose | word recall | engine ms (mean) | process wall ms (median of reps, mean) |
|---|---|---|---|---|---|---|---|---|---|
| ink-analyzer | strokes: cursive (cursive) | 3 | 1.7% | 8.8% | 1.7% | 8.8% | 94.7% | 285 | 519 |
| ink-analyzer | strokes: cursive (scriptc) | 3 | 91.3% | 117.1% | 88.2% | 109.4% | 11.8% | 589 | 908 |
| ink-analyzer | strokes: cursive (scripts) | 3 | 0.3% | 1.8% | 0.3% | 1.8% | 98.2% | 270 | 505 |
| ink-analyzer | strokes: print (Hershey futural) | 3 | 5.3% | 12.3% | 4.3% | 8.8% | 91.2% | 305 | 562 |
| ink-recognizer | strokes: cursive (cursive) | 3 | 0.7% | 1.8% | 0.7% | 1.8% | 98.2% | 285 | 551 |
| ink-recognizer | strokes: cursive (scriptc) | 3 | 43.7% | 76.3% | 42.7% | 74.6% | 27.2% | 649 | 889 |
| ink-recognizer | strokes: cursive (scripts) | 3 | 0.3% | 1.8% | 0.3% | 1.8% | 98.2% | 309 | 592 |
| ink-recognizer | strokes: print (Hershey futural) | 3 | 0.3% | 3.5% | 0.3% | 3.5% | 98.2% | 234 | 467 |
| ocr | handwriting-font images (proxy) | 9 | 41.4% | 56.2% | 39.5% | 59.2% | 45.0% | 27 | 59 |
| ocr | low-res | 3 | 0.4% | 1.6% | 0.5% | 1.5% | 98.8% | 28 | 58 |
| ocr | photographed | 4 | 36.2% | 46.2% | 35.6% | 44.7% | 56.4% | 108 | 168 |
| ocr | printed (300 DPI) | 6 | 0.2% | 1.3% | 0.1% | 0.3% | 99.7% | 82 | 126 |
| ocr | stroke sets rendered to PNG then OCR | 12 | 63.7% | 75.0% | 61.1% | 74.6% | 25.9% | 39 | 71 |

### Per sample

| Engine | Sample | CER strict | WER strict | CER loose | WER loose | engine ms | wall ms |
|---|---|---|---|---|---|---|---|
| ink-analyzer | stroke-cursive-multiline | 5.0% | 26.3% | 5.0% | 26.3% | 327 | 596.3 |
| ink-analyzer | stroke-cursive-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 266 | 489.7 |
| ink-analyzer | stroke-cursive-words | 0.0% | 0.0% | 0.0% | 0.0% | 264 | 470 |
| ink-analyzer | stroke-futural-multiline | 16.0% | 36.8% | 13.0% | 26.3% | 337 | 572.7 |
| ink-analyzer | stroke-futural-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 245 | 493.6 |
| ink-analyzer | stroke-futural-words | 0.0% | 0.0% | 0.0% | 0.0% | 332 | 618.9 |
| ink-analyzer | stroke-scriptc-multiline | 92.0% | 126.3% | 87.0% | 115.8% | 842 | 1259.3 |
| ink-analyzer | stroke-scriptc-sentence | 91.7% | 112.5% | 87.5% | 100.0% | 450 | 754.9 |
| ink-analyzer | stroke-scriptc-words | 90.2% | 112.5% | 90.2% | 112.5% | 475 | 708.6 |
| ink-analyzer | stroke-scripts-multiline | 1.0% | 5.3% | 1.0% | 5.3% | 310 | 569.5 |
| ink-analyzer | stroke-scripts-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 244 | 468.6 |
| ink-analyzer | stroke-scripts-words | 0.0% | 0.0% | 0.0% | 0.0% | 255 | 477.7 |
| ink-recognizer | stroke-cursive-multiline | 2.0% | 5.3% | 2.0% | 5.3% | 351 | 609.7 |
| ink-recognizer | stroke-cursive-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 202 | 457.4 |
| ink-recognizer | stroke-cursive-words | 0.0% | 0.0% | 0.0% | 0.0% | 303 | 586.1 |
| ink-recognizer | stroke-futural-multiline | 1.0% | 10.5% | 1.0% | 10.5% | 375 | 648.6 |
| ink-recognizer | stroke-futural-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 138 | 328.4 |
| ink-recognizer | stroke-futural-words | 0.0% | 0.0% | 0.0% | 0.0% | 189 | 425 |
| ink-recognizer | stroke-scriptc-multiline | 49.0% | 78.9% | 46.0% | 73.7% | 963 | 1239.6 |
| ink-recognizer | stroke-scriptc-sentence | 31.3% | 50.0% | 31.3% | 50.0% | 454 | 656.8 |
| ink-recognizer | stroke-scriptc-words | 51.0% | 100.0% | 51.0% | 100.0% | 530 | 771.6 |
| ink-recognizer | stroke-scripts-multiline | 1.0% | 5.3% | 1.0% | 5.3% | 477 | 822.4 |
| ink-recognizer | stroke-scripts-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 184 | 436.6 |
| ink-recognizer | stroke-scripts-words | 0.0% | 0.0% | 0.0% | 0.0% | 265 | 518.4 |
| ocr | hwimg-caveat-1 | 34.1% | 55.6% | 30.5% | 61.1% | 27 | 57.4 |
| ocr | hwimg-caveat-2 | 30.1% | 57.9% | 28.3% | 78.9% | 27 | 55.8 |
| ocr | hwimg-caveat-3 | 27.7% | 38.9% | 23.7% | 50.0% | 26 | 55.7 |
| ocr | hwimg-homemadeapple-1 | 73.4% | 94.4% | 69.9% | 88.9% | 34 | 66.1 |
| ocr | hwimg-homemadeapple-2 | 89.9% | 94.4% | 87.4% | 94.4% | 26 | 57.9 |
| ocr | hwimg-homemadeapple-3 | 88.2% | 100.0% | 86.6% | 100.0% | 32 | 64 |
| ocr | hwimg-indieflower-1 | 17.2% | 31.6% | 17.4% | 31.6% | 27 | 61.1 |
| ocr | hwimg-indieflower-2 | 1.1% | 5.6% | 1.1% | 5.6% | 28 | 61.9 |
| ocr | hwimg-indieflower-3 | 11.2% | 27.8% | 10.3% | 22.2% | 20 | 50.2 |
| ocr | lowres-100dpi-times | 0.8% | 3.7% | 0.9% | 3.6% | 31 | 61.6 |
| ocr | lowres-150dpi-arial | 0.0% | 0.0% | 0.0% | 0.0% | 32 | 62.7 |
| ocr | lowres-72dpi-georgia | 0.5% | 0.9% | 0.5% | 0.9% | 21 | 50 |
| ocr | photo-a-mild | 1.6% | 7.3% | 1.1% | 5.4% | 107 | 172.2 |
| ocr | photo-b-moderate | 25.7% | 46.7% | 24.7% | 45.0% | 112 | 174.7 |
| ocr | photo-c-rough | 99.0% | 100.0% | 99.0% | 100.0% | 104 | 149.6 |
| ocr | photo-d-skew5 | 18.5% | 30.6% | 17.6% | 28.4% | 109 | 175.2 |
| ocr | printed-arial-11pt | 0.0% | 0.0% | 0.0% | 0.0% | 87 | 123.6 |
| ocr | printed-calibri-9pt | 0.0% | 0.0% | 0.0% | 0.0% | 70 | 115.8 |
| ocr | printed-courier-10pt | 0.3% | 3.8% | 0.0% | 0.0% | 80 | 119.8 |
| ocr | printed-georgia-14pt | 0.0% | 0.0% | 0.0% | 0.0% | 93 | 144 |
| ocr | printed-times-11pt | 0.7% | 3.7% | 0.3% | 1.8% | 79 | 127 |
| ocr | printed-verdana-11pt | 0.0% | 0.0% | 0.0% | 0.0% | 82 | 125 |
| ocr | strokepng-cursive-multiline | 82.0% | 100.0% | 74.0% | 94.7% | 47 | 79.2 |
| ocr | strokepng-cursive-sentence | 90.0% | 100.0% | 88.0% | 100.0% | 41 | 76.1 |
| ocr | strokepng-cursive-words | 80.4% | 100.0% | 76.5% | 100.0% | 32 | 62.8 |
| ocr | strokepng-futural-multiline | 0.0% | 0.0% | 0.0% | 0.0% | 60 | 87.6 |
| ocr | strokepng-futural-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 20 | 50.4 |
| ocr | strokepng-futural-words | 0.0% | 0.0% | 0.0% | 0.0% | 19 | 47.3 |
| ocr | strokepng-scriptc-multiline | 78.0% | 100.0% | 77.0% | 100.0% | 60 | 91.7 |
| ocr | strokepng-scriptc-sentence | 81.3% | 100.0% | 81.3% | 100.0% | 33 | 67.5 |
| ocr | strokepng-scriptc-words | 86.3% | 100.0% | 86.3% | 100.0% | 37 | 62.4 |
| ocr | strokepng-scripts-multiline | 85.0% | 100.0% | 77.0% | 100.0% | 49 | 80.3 |
| ocr | strokepng-scripts-sentence | 93.3% | 100.0% | 93.3% | 100.0% | 20 | 59.6 |
| ocr | strokepng-scripts-words | 88.2% | 100.0% | 80.4% | 100.0% | 53 | 86.5 |
