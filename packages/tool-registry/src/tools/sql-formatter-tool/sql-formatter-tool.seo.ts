import type { ToolSeoCopy } from '@dude-devtools/domain/shared/models/tool-metadata.model';

// Hand-written public page copy (PD-209); read by scripts/generate-seo.mjs only, never imported by the app. Literal-only.
export const seo: ToolSeoCopy = {
    headline: 'SQL Formatter and Minifier',
    description: 'Format or minify SQL for Standard SQL, PostgreSQL, MySQL, MariaDB, SQLite, SQL Server and Oracle PL/SQL. Runs locally in your browser; nothing is uploaded.',
    intro: 'Paste a query to pretty-print it with readable line breaks, or minify it onto a compact form. Choose the dialect that matches your database. It runs locally in your browser, so queries are not uploaded.',
    steps: [
        'Paste your SQL into the SQL box, or use Open file to load a .sql file.',
        'Pick a Dialect: Standard SQL, PostgreSQL, MySQL, MariaDB, SQLite, SQL Server (T-SQL) or Oracle (PL/SQL).',
        'Set Mode to Format for readable output or Minify for a compact one.',
        'Copy the result with the copy button or save it as a file.',
    ],
    faq: [
        { q: 'Which SQL dialects are supported?', a: 'Standard SQL, PostgreSQL, MySQL, MariaDB, SQLite, SQL Server (T-SQL) and Oracle (PL/SQL). Pick the one that matches your database for the best keyword handling.' },
        { q: 'What does minify do to SQL?', a: 'Minify rewrites the query in a compact form instead of the multi-line layout that Format produces. Use Format when you want to read a query and Minify when you want it short.' },
        { q: 'Does it run my query or send it anywhere?', a: 'No. It only formats the text, and it never connects to a database. Formatting runs locally in your browser and nothing is uploaded.' },
    ],
};
