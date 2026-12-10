### Per class (mean over samples)

| Engine | Class | n | CER strict | WER strict | CER loose | WER loose | word recall | engine ms (mean) | process wall ms (median of reps, mean) |
|---|---|---|---|---|---|---|---|---|---|
| ink-recognizer | samsung synthetic: filled | 12 | 10.7% | 20.6% | 10.5% | 20.2% | 80.3% | 516 | 1006 |
| ink-recognizer | samsung synthetic: filled-ruled | 12 | 10.7% | 20.6% | 10.5% | 20.2% | 80.3% | 404 | 690 |
| ink-recognizer | samsung synthetic: stroked | 12 | 11.1% | 20.7% | 10.9% | 20.2% | 80.6% | 390 | 658 |

### Per sample

| Engine | Sample | CER strict | WER strict | CER loose | WER loose | engine ms | wall ms |
|---|---|---|---|---|---|---|---|
| ink-recognizer | samsung-filled-cursive-multiline | 1.0% | 5.3% | 1.0% | 5.3% | 916 | 1760 |
| ink-recognizer | samsung-filled-cursive-sentence | 2.0% | 10.0% | 2.0% | 10.0% | 555 | 1188 |
| ink-recognizer | samsung-filled-cursive-words | 0.0% | 0.0% | 0.0% | 0.0% | 350 | 909 |
| ink-recognizer | samsung-filled-futural-multiline | 2.0% | 10.5% | 2.0% | 10.5% | 806 | 1623 |
| ink-recognizer | samsung-filled-futural-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 450 | 1389 |
| ink-recognizer | samsung-filled-futural-words | 0.0% | 0.0% | 0.0% | 0.0% | 469 | 936 |
| ink-recognizer | samsung-filled-ruled-cursive-multiline | 1.0% | 5.3% | 1.0% | 5.3% | 538 | 920 |
| ink-recognizer | samsung-filled-ruled-cursive-sentence | 2.0% | 10.0% | 2.0% | 10.0% | 269 | 584 |
| ink-recognizer | samsung-filled-ruled-cursive-words | 0.0% | 0.0% | 0.0% | 0.0% | 267 | 569 |
| ink-recognizer | samsung-filled-ruled-futural-multiline | 2.0% | 10.5% | 2.0% | 10.5% | 463 | 730 |
| ink-recognizer | samsung-filled-ruled-futural-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 179 | 447 |
| ink-recognizer | samsung-filled-ruled-futural-words | 0.0% | 0.0% | 0.0% | 0.0% | 231 | 469 |
| ink-recognizer | samsung-filled-ruled-scriptc-multiline | 48.0% | 78.9% | 46.0% | 73.7% | 1100 | 1384 |
| ink-recognizer | samsung-filled-ruled-scriptc-sentence | 25.0% | 50.0% | 25.0% | 50.0% | 464 | 727 |
| ink-recognizer | samsung-filled-ruled-scriptc-words | 49.0% | 87.5% | 49.0% | 87.5% | 491 | 782 |
| ink-recognizer | samsung-filled-ruled-scripts-multiline | 1.0% | 5.3% | 1.0% | 5.3% | 420 | 706 |
| ink-recognizer | samsung-filled-ruled-scripts-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 194 | 452 |
| ink-recognizer | samsung-filled-ruled-scripts-words | 0.0% | 0.0% | 0.0% | 0.0% | 225 | 514 |
| ink-recognizer | samsung-filled-scriptc-multiline | 48.0% | 78.9% | 46.0% | 73.7% | 959 | 1275 |
| ink-recognizer | samsung-filled-scriptc-sentence | 25.0% | 50.0% | 25.0% | 50.0% | 333 | 532 |
| ink-recognizer | samsung-filled-scriptc-words | 49.0% | 87.5% | 49.0% | 87.5% | 454 | 706 |
| ink-recognizer | samsung-filled-scripts-multiline | 1.0% | 5.3% | 1.0% | 5.3% | 459 | 744 |
| ink-recognizer | samsung-filled-scripts-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 209 | 529 |
| ink-recognizer | samsung-filled-scripts-words | 0.0% | 0.0% | 0.0% | 0.0% | 237 | 480 |
| ink-recognizer | samsung-stroked-cursive-multiline | 1.0% | 5.3% | 1.0% | 5.3% | 436 | 721 |
| ink-recognizer | samsung-stroked-cursive-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 245 | 538 |
| ink-recognizer | samsung-stroked-cursive-words | 0.0% | 0.0% | 0.0% | 0.0% | 219 | 476 |
| ink-recognizer | samsung-stroked-futural-multiline | 2.0% | 10.5% | 2.0% | 10.5% | 449 | 723 |
| ink-recognizer | samsung-stroked-futural-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 194 | 439 |
| ink-recognizer | samsung-stroked-futural-words | 0.0% | 0.0% | 0.0% | 0.0% | 234 | 520 |
| ink-recognizer | samsung-stroked-scriptc-multiline | 53.0% | 89.5% | 51.0% | 84.2% | 1212 | 1549 |
| ink-recognizer | samsung-stroked-scriptc-sentence | 22.9% | 37.5% | 22.9% | 37.5% | 418 | 688 |
| ink-recognizer | samsung-stroked-scriptc-words | 52.9% | 100.0% | 52.9% | 100.0% | 454 | 703 |
| ink-recognizer | samsung-stroked-scripts-multiline | 1.0% | 5.3% | 1.0% | 5.3% | 393 | 657 |
| ink-recognizer | samsung-stroked-scripts-sentence | 0.0% | 0.0% | 0.0% | 0.0% | 180 | 398 |
| ink-recognizer | samsung-stroked-scripts-words | 0.0% | 0.0% | 0.0% | 0.0% | 241 | 480 |
