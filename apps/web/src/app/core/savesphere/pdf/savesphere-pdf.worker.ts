// The pdf.js worker of the SaveSphere PDF viewer (32-SS4, Milestone 977, PD-225), built by Angular as its own worker chunk so neither pdf.js nor this worker is in the initial bundle. Importing the legacy
// worker module starts it: pdf.js sets itself up on the worker's global scope when it finds itself in a worker. The legacy build runs in every browser the app supports (the modern one needs newer built-ins).
import 'pdfjs-dist/legacy/build/pdf.worker.mjs';
