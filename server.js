const express = require('express');
const compression = require('compression');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cloudinary = require('cloudinary').v2;
const webpush = require('web-push');
webpush.setVapidDetails(
  'mailto:lokalniplodovi@gmail.com',
  process.env.VAPID_PUBLIC_KEY,
  process.env.VAPID_PRIVATE_KEY
);

const app = express();

// ===== SLUG HELPER (za SEO-prijateljske URL-ove blog postova) =====
// Pretvara "Kako pravim pravi domaći ajvar" u "kako-pravim-pravi-domaci-ajvar"
// (podržava i ćirilicu i latinicu sa kvačicama)
function napraviSlug(tekst) {
  const cirilicaLatinica = {
    а:'a', б:'b', в:'v', г:'g', д:'d', ђ:'dj', е:'e', ж:'z', з:'z', и:'i',
    ј:'j', к:'k', л:'l', љ:'lj', м:'m', н:'n', њ:'nj', о:'o', п:'p', р:'r',
    с:'s', т:'t', ћ:'c', у:'u', ф:'f', х:'h', ц:'c', ч:'c', џ:'dz', ш:'s',
    А:'a', Б:'b', В:'v', Г:'g', Д:'d', Ђ:'dj', Е:'e', Ж:'z', З:'z', И:'i',
    Ј:'j', К:'k', Л:'l', Љ:'lj', М:'m', Н:'n', Њ:'nj', О:'o', П:'p', Р:'r',
    С:'s', Т:'t', Ћ:'c', У:'u', Ф:'f', Х:'h', Ц:'c', Ч:'c', Џ:'dz', Ш:'s',
  };
  const latinicaKvacice = { č:'c', ć:'c', š:'s', đ:'dj', ž:'z', Č:'c', Ć:'c', Š:'s', Đ:'dj', Ž:'z' };
  const zamene = { ...cirilicaLatinica, ...latinicaKvacice };
  return (tekst || 'post')
    .split('').map(k => zamene[k] || k).join('')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '') || 'post';
}

// ===== GZIP KOMPRESIJA =====
app.use(compression());

// ===== BREVO SETUP (HTTP API — izbegava blokiran SMTP port na Railway-u) =====
async function brevoPosaljiMejl(to, subject, html) {
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'api-key': process.env.BREVO_API_KEY
    },
    body: JSON.stringify({
      sender: { email: 'lokalniplodovi@gmail.com', name: 'LokalniPlodovi' },
      to: [{ email: to }],
      subject,
      htmlContent: html
    })
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Brevo API greška (${res.status}): ${errText}`);
  }
  return res.json();
}

async function posaljiEmailNotifikaciju(email, ime, odKoga) {
  try {
    await brevoPosaljiMejl(
      email,
      '📬 Imate novu poruku na LokalniPlodovi',
      `<div style="font-family:Arial,sans-serif;max-width:500px;margin:0 auto;padding:20px;">
        <h2 style="color:#2e7d32;">🌿 LokalniPlodovi</h2>
        <p>Pozdrav <strong>${ime}</strong>,</p>
        <p>Dobili ste novu poruku od korisnika <strong>${odKoga}</strong>.</p>
        <a href="https://lokalniplodovi.rs/moj-profil.html" style="display:inline-block;background:#2e7d32;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;margin-top:10px;">Pogledaj poruku</a>
        <p style="color:#999;font-size:12px;margin-top:30px;">LokalniPlodovi • lokalniplodovi.rs</p>
      </div>`
    );
    console.log('✅ Email poslat na:', email);
  } catch (err) {
    console.error('❌ Email greška:', err.message);
  }
}

async function posaljiGrupniEmail(emailovi, naslov, poruka) {
  const rezultati = { uspesno: 0, neuspesno: 0 };
  for (const email of emailovi) {
    try {
      await brevoPosaljiMejl(
        email,
        naslov,
        `<div style="font-family:Arial,sans-serif;max-width:500px;margin:0 auto;padding:20px;">
          <h2 style="color:#2e7d32;">🌿 LokalniPlodovi</h2>
          <div style="background:#f5f5f5;padding:15px;border-radius:8px;">${poruka.replace(/\n/g,'<br>')}</div>
          <a href="https://lokalniplodovi.rs" style="display:inline-block;background:#2e7d32;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;margin-top:10px;">Poseti sajt</a>
          <p style="color:#999;font-size:12px;margin-top:30px;">LokalniPlodovi • lokalniplodovi.rs</p>
        </div>`
      );
      rezultati.uspesno++;
    } catch (err) {
      console.error('Greška za:', email, err.message);
      rezultati.neuspesno++;
    }
  }
  return rezultati;
}
// ===== KRAJ BREVO SETUP =====

// ===== PUSH NOTIFIKACIJE HELPER =====
async function posaljiPushNotifikaciju(userId, naslov, telo, url) {
  try {
    const subs = await pool.query('SELECT * FROM push_subscriptions WHERE "userId" = $1', [userId]);
    for (const sub of subs.rows) {
      const pushConfig = {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.p256dh, auth: sub.auth }
      };
      const payload = JSON.stringify({ title: naslov, body: telo, url: url || '/' });
      try {
        await webpush.sendNotification(pushConfig, payload);
      } catch (err) {
        // Ako je pretplata istekla/nevažeća, obriši je iz baze
        if (err.statusCode === 404 || err.statusCode === 410) {
          await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [sub.endpoint]);
        } else {
          console.error('Push greška:', err.message);
        }
      }
    }
  } catch (err) {
    console.error('Push notifikacija greška:', err.message);
  }
}
// =====================================

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, x-admin-password');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.use(express.json({ limit: '2mb' }));

// ===== DRUŠTVENE MREŽE: čišćenje i provera unetog naloga ili linka =====
// Vraća ispravan https link, ili null ako je polje prazno.
// Baca grešku (sa porukom za korisnika) ako uneto nije ispravno.
function normalizujMrezu(vrednost, mreza) {
  let v = (vrednost || '').toString().trim();
  if (!v) return null;
  if (v.length > 200) throw new Error('Unos je predugačak');
  const kaoLink = (s) => new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);

  if (mreza === 'instagram') {
    v = v.replace(/^@/, '');
    if (/^(https?:\/\/|www\.|instagram\.com|instagr\.am)/i.test(v)) {
      let u;
      try { u = kaoLink(v); } catch (e) { throw new Error('Instagram link nije ispravan'); }
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      if (host !== 'instagram.com') throw new Error('Instagram link nije ispravan');
      v = u.pathname.split('/').filter(Boolean)[0] || '';
    }
    if (!/^[A-Za-z0-9._]{1,30}$/.test(v)) throw new Error('Instagram nalog nije ispravan (npr. @lokalniplodovi)');
    return 'https://www.instagram.com/' + v + '/';
  }

  // Facebook
  if (/^(https?:\/\/|www\.|m\.|web\.|facebook\.com)/i.test(v)) {
    let u;
    try { u = kaoLink(v); } catch (e) { throw new Error('Facebook link nije ispravan'); }
    const host = u.hostname.toLowerCase().replace(/^(www\.|m\.|web\.|mbasic\.)/, '');
    if (host !== 'facebook.com') throw new Error('Facebook link nije ispravan');
    const putanja = u.pathname.replace(/\/+$/, '');
    if (putanja === '/profile.php') {
      const id = u.searchParams.get('id') || '';
      if (!/^\d{5,25}$/.test(id)) throw new Error('Facebook link nije ispravan');
      return 'https://www.facebook.com/profile.php?id=' + id;
    }
    if (!putanja || !/^\/[A-Za-z0-9._\-\/]+$/.test(putanja)) throw new Error('Facebook link nije ispravan');
    return 'https://www.facebook.com' + putanja;
  }
  if (!/^[A-Za-z0-9.\-]{3,50}$/.test(v)) throw new Error('Facebook stranica nije ispravna (nalepite link vaše stranice)');
  return 'https://www.facebook.com/' + v;
}
function normalizeText(str) {
  if (!str) return '';
  return str
    .toLowerCase()
    .replace(/š/g, 's')
    .replace(/đ/g, 'dj')
    .replace(/č/g, 'c')
    .replace(/ć/g, 'c')
    .replace(/ž/g, 'z');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function uploadSlika(base64) {
  if (!base64) return null;
  if (base64.startsWith('http')) return base64;
  try {
    const result = await cloudinary.uploader.upload(base64, {
      folder: 'lokalni-plodovi',
      transformation: [
        { quality: 'auto:good' },
        { width: 800, crop: 'limit' }
      ]
    });
    return result.secure_url;
  } catch (err) {
    console.error('Cloudinary upload greška:', err);
    return base64;
  }
}

async function initDB() {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS users (id SERIAL PRIMARY KEY, ime TEXT, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL, telefon TEXT, lokacija TEXT, nise TEXT, opis TEXT, slika TEXT, cover_slika TEXT, tip TEXT DEFAULT 'prodavac', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS slika TEXT`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS cover_slika TEXT`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS tip TEXT DEFAULT 'prodavac'`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT UNIQUE`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS aktivan BOOLEAN DEFAULT true`);
    await pool.query(`CREATE TABLE IF NOT EXISTS proizvodi (id SERIAL PRIMARY KEY, "userId" INTEGER, naziv TEXT, opis TEXT, cena NUMERIC, kolicina NUMERIC, "glavnaNisa" TEXT, podnisa TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await pool.query(`ALTER TABLE proizvodi ADD COLUMN IF NOT EXISTS slika TEXT`);
    // Redosled proizvoda na tezgi (prodavac sam bira koji ide prvi). NULL = nije zadat, ostaje stari redosled.
    await pool.query(`ALTER TABLE proizvodi ADD COLUMN IF NOT EXISTS redosled INTEGER`);
    await pool.query(`CREATE TABLE IF NOT EXISTS objave (id SERIAL PRIMARY KEY, "userId" INTEGER NOT NULL, tekst TEXT NOT NULL, slika TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await pool.query(`ALTER TABLE objave ADD COLUMN IF NOT EXISTS slika TEXT`);
    await pool.query(`ALTER TABLE objave ADD COLUMN IF NOT EXISTS video TEXT`);
    await pool.query(`CREATE TABLE IF NOT EXISTS poruke (id SERIAL PRIMARY KEY, od_user_id INTEGER NOT NULL, ka_user_id INTEGER NOT NULL, tekst TEXT NOT NULL, procitano BOOLEAN DEFAULT FALSE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS ocene (id SERIAL PRIMARY KEY, od_user_id INTEGER NOT NULL, za_user_id INTEGER NOT NULL, ocena INTEGER NOT NULL CHECK (ocena >= 1 AND ocena <= 5), komentar TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE(od_user_id, za_user_id))`);
    await pool.query(`CREATE TABLE IF NOT EXISTS lista_zelja (id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL, proizvod_id INTEGER NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, proizvod_id))`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS lat NUMERIC`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS lng NUMERIC`);
    // Društvene mreže prodavaca + saglasnost za objavu
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS instagram TEXT`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS facebook TEXT`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS mreze_odgovor BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS saglasnost_objave BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS saglasnost_vreme TIMESTAMPTZ`);

    // ===== BLOG TABELA =====
    await pool.query(`CREATE TABLE IF NOT EXISTS blogovi (
      id SERIAL PRIMARY KEY,
      "userId" INTEGER NOT NULL,
      naslov TEXT NOT NULL,
      tekst TEXT NOT NULL,
      slika TEXT,
      video TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`ALTER TABLE blogovi ADD COLUMN IF NOT EXISTS slika TEXT`);
    await pool.query(`ALTER TABLE blogovi ADD COLUMN IF NOT EXISTS video TEXT`);
    await pool.query(`ALTER TABLE blogovi ADD COLUMN IF NOT EXISTS slug TEXT`);
    // Popuni slug za postojeće blog postove koji ga još nemaju (jednokratno, bezbedno
    // da se pokrene više puta — radi samo na redovima gde je slug još prazan)
    try {
      const zauzeti = new Set(
        (await pool.query(`SELECT slug FROM blogovi WHERE slug IS NOT NULL`)).rows.map(r => r.slug)
      );
      const bezSluga = (await pool.query(`SELECT id, naslov FROM blogovi WHERE slug IS NULL ORDER BY id ASC`)).rows;
      for (const red of bezSluga) {
        let osnova = napraviSlug(red.naslov);
        let kandidat = osnova;
        let brojac = 2;
        while (zauzeti.has(kandidat)) { kandidat = `${osnova}-${brojac++}`; }
        zauzeti.add(kandidat);
        await pool.query(`UPDATE blogovi SET slug = $1 WHERE id = $2`, [kandidat, red.id]);
      }
      if (bezSluga.length > 0) console.log(`Popunjen slug za ${bezSluga.length} postojećih blog postova.`);
    } catch (e) { console.error('Greška pri popunjavanju slug-ova za blog:', e); }
    // =======================

    // ===== PUSH NOTIFIKACIJE TABELA =====
    await pool.query(`CREATE TABLE IF NOT EXISTS push_subscriptions (
      id SERIAL PRIMARY KEY,
      "userId" INTEGER NOT NULL,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);
    // =====================================

    // ===== KLIKOVI NA TELEFON (praćenje interesovanja kupaca) =====
    await pool.query(`CREATE TABLE IF NOT EXISTS klikovi_telefon (
      id SERIAL PRIMARY KEY,
      prodavac_id INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);
    // ===============================================================

    // ===== OGLASNIK =====
    await pool.query(`CREATE TABLE IF NOT EXISTS oglasi (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      naslov TEXT NOT NULL,
      opis TEXT NOT NULL,
      kategorija TEXT NOT NULL,
      cena NUMERIC,
      mesto TEXT NOT NULL,
      telefon TEXT NOT NULL,
      slike TEXT DEFAULT '[]',
      istice TIMESTAMPTZ NOT NULL,
      istaknut_do TIMESTAMPTZ,
      aktivan BOOLEAN DEFAULT TRUE,
      prijave INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS oglasi_istice_idx ON oglasi (istice)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS baner_klikovi (
      id SERIAL PRIMARY KEY,
      baner TEXT NOT NULL,
      visitor_id TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS baner_klikovi_idx ON baner_klikovi (baner, created_at)`);
    // ====================

    // ===== RESET LOZINKE (tokeni za "Zaboravljena lozinka") =====
    // Čuva se samo hash tokena, pa ni ko vidi bazu ne može da iskoristi link.
    await pool.query(`CREATE TABLE IF NOT EXISTS reset_tokeni (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS reset_tokeni_user_idx ON reset_tokeni (user_id)`);
    // ============================================================

    console.log('Baza inicijalizovana uspešno!');
  } catch (err) {
    console.error('Greška pri inicijalizaciji baze:', err.message);
  }
}

initDB();

setInterval(() => {
  pool.query('SELECT 1').catch(() => {});
}, 4 * 60 * 1000);

const JWT_SECRET = process.env.JWT_SECRET || 'promeni-ovo-u-dug-random-string-za-produkciju-2026';

app.get('/test', (req, res) => {
  res.send('Backend radi! Trenutno vreme: ' + new Date().toISOString());
});

// ===== SSR ZA BLOG.HTML =====
const fs = require('fs');
const path = require('path');

app.get('/blog.html', async (req, res) => {
  const id = req.query.id;
  if (!id) return res.sendFile(path.join(__dirname, 'public', 'blog.html'));
  try {
    const result = await pool.query(
      `SELECT b.naslov, b.tekst, b.slika, u.ime as "autorIme" FROM blogovi b JOIN users u ON b."userId" = u.id WHERE b.id = $1`,
      [id]
    );
    if (!result.rows[0]) return res.sendFile(path.join(__dirname, 'public', 'blog.html'));
    const b = result.rows[0];
    const naslov = (b.naslov || 'Blog – LokalniPlodovi').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const opis = (b.tekst || '').substring(0, 160).replace(/\n/g, ' ').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const slika = (b.slika && b.slika.startsWith('http')) ? b.slika : 'https://lokalniplodovi.rs/og-slika.jpg';
    const blogUrl = `https://lokalniplodovi.rs/blog.html?id=${id}`;
    let html = fs.readFileSync(path.join(__dirname, 'public', 'blog.html'), 'utf8');
    html = html
      .replace(/<title id="page-title">.*?<\/title>/, `<title id="page-title">${naslov} – LokalniPlodovi</title>`)
      .replace(/(<meta property="og:title"[^>]*content=")[^"]*(")/,`$1${naslov}$2`)
      .replace(/(<meta property="og:description"[^>]*content=")[^"]*(")/,`$1${opis}$2`)
      .replace(/(<meta property="og:url"[^>]*content=")[^"]*(")/,`$1${blogUrl}$2`)
      .replace(/(<meta property="og:image"[^>]*content=")[^"]*(")/,`$1${slika}$2`)
      .replace(/(<meta name="description"[^>]*content=")[^"]*(")/,`$1${opis}$2`);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) {
    console.error('SSR greška za blog.html:', err);
    res.sendFile(path.join(__dirname, 'public', 'blog.html'));
  }
});

// ===== OG META TAGOVI ZA FACEBOOK SHARE =====
app.get('/blog-share/:id', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT b.naslov, b.tekst, b.slika, u.ime as "autorIme" FROM blogovi b JOIN users u ON b."userId" = u.id WHERE b.id = $1`,
      [req.params.id]
    );
    if (!result.rows[0]) return res.status(404).send('Blog nije pronađen');
    const b = result.rows[0];
    const naslov = b.naslov.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const opis = b.tekst.substring(0, 160).replace(/\n/g, ' ').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const slika = (b.slika && b.slika.startsWith('http')) ? b.slika : 'https://lokalniplodovi.rs/og-slika.jpg';
    const url = `https://lokalniplodovi.rs/blog.html?id=${req.params.id}`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html><html lang="sr"><head><meta charset="UTF-8"><meta property="og:title" content="${naslov}"><meta property="og:description" content="${opis}"><meta property="og:image" content="${slika}"><meta property="og:url" content="${url}"><meta property="og:type" content="article"><meta property="og:site_name" content="LokalniPlodovi"><meta property="og:locale" content="sr_RS"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${naslov}"><meta name="twitter:description" content="${opis}"><meta name="twitter:image" content="${slika}"><title>${naslov} – LokalniPlodovi</title></head><body><p>Preusmeravanje na blog post...</p><script>window.location.href='${url}';</script></body></html>`);
  } catch (err) {
    console.error('Blog share greška:', err);
    res.status(500).send('Greška na serveru');
  }
});

// ===== USERNAME RUTE =====
app.get('/p/:username', async (req, res) => {
  try {
    const result = await pool.query(`SELECT id FROM users WHERE username = $1`, [req.params.username]);
    if (!result.rows[0]) return res.status(404).send('Profil nije pronađen');
    res.redirect(`https://lokalniplodovi.rs/moj-profil.html?userId=${result.rows[0].id}`);
  } catch (err) { res.status(500).send('Greška na serveru'); }
});

app.post('/profile/username', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const { username } = req.body;
    if (!username) return res.status(400).json({ error: 'Username je obavezan' });
    if (!/^[a-z0-9\-_]+$/.test(username)) return res.status(400).json({ error: 'Username sme da sadrži samo mala slova, brojeve, - i _' });
    if (username.length < 3 || username.length > 30) return res.status(400).json({ error: 'Username mora biti između 3 i 30 karaktera' });
    await pool.query(`UPDATE users SET username = $1 WHERE id = $2`, [username, decoded.userId]);
    res.json({ message: 'Username uspešno postavljen!', link: `https://lokalniplodovi.rs/p/${username}` });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Ovaj username već postoji, izaberite drugi' });
    res.status(500).json({ error: err.message });
  }
});

app.get('/profile/username/provjeri/:username', async (req, res) => {
  try {
    const result = await pool.query(`SELECT id FROM users WHERE username = $1`, [req.params.username]);
    res.json({ slobodan: result.rows.length === 0 });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ===== RANDOM PROIZVODI ZA TRAKU =====
app.get('/random-proizvodi', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT p.id, p.naziv, p.cena, p."glavnaNisa", p.podnisa,
             u.id as "prodavacId", u.ime as "prodavacIme", u.lokacija as "prodavacLokacija"
      FROM proizvodi p
      JOIN users u ON p."userId" = u.id
      WHERE p.naziv IS NOT NULL AND p.cena IS NOT NULL
      ORDER BY RANDOM()
      LIMIT 12
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('Greška pri učitavanju random proizvoda:', err);
    res.status(500).json({ error: 'Greška na serveru' });
  }
});
// =====================================

// ===== ŽIVE BROJKE ZA POČETNU: koliko prodavaca/proizvoda ima po nišama =====
// Prodavac se računa u nišu ako u njoj ima bar jedan proizvod. Računaju se samo aktivni prodavci
// (isti kao na stranici "Svi prodavci"). Odgovor se čuva u memoriji 5 minuta da ne opterećuje bazu.
function kljucNise(naziv) {
  const t = normalizeText(String(naziv || '')).trim();
  if (t.startsWith('voc')) return 'voce';
  if (t.startsWith('povr')) return 'povrce';
  if (t.startsWith('mle')) return 'mlecni';
  if (t.startsWith('meso')) return 'meso';
  if (t.startsWith('med')) return 'med';
  if (t.startsWith('jaj')) return 'jaja';
  if (t.startsWith('bilj') || t.startsWith('zdrav')) return 'zdravlje';
  if (t.startsWith('domac')) return 'domaca-radinost';
  if (t.startsWith('oras')) return 'orasasti';
  return null;
}

let statNiseKes = null;
let statNiseKesVreme = 0;
const STAT_NISE_KES_MS = 5 * 60 * 1000;

app.get('/statistika-nisa', async (req, res) => {
  try {
    if (statNiseKes && Date.now() - statNiseKesVreme < STAT_NISE_KES_MS) {
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.json(statNiseKes);
    }
    const prodavciUkupno = await pool.query(
      `SELECT COUNT(*)::int AS broj FROM users WHERE (tip = 'prodavac' OR tip IS NULL) AND aktivan IS NOT FALSE`
    );
    const redovi = await pool.query(
      `SELECT p."glavnaNisa" AS nisa, p."userId" AS uid, COUNT(*)::int AS n
       FROM proizvodi p JOIN users u ON p."userId" = u.id
       WHERE (u.tip = 'prodavac' OR u.tip IS NULL) AND u.aktivan IS NOT FALSE
       GROUP BY p."glavnaNisa", p."userId"`
    );
    const nise = {};
    const prodavciPoNisi = {};
    let proizvodaUkupno = 0;
    for (const r of redovi.rows) {
      proizvodaUkupno += r.n;
      const k = kljucNise(r.nisa);
      if (!k) continue;
      if (!nise[k]) { nise[k] = { prodavaca: 0, proizvoda: 0 }; prodavciPoNisi[k] = new Set(); }
      nise[k].proizvoda += r.n;
      prodavciPoNisi[k].add(r.uid);
    }
    for (const k of Object.keys(nise)) nise[k].prodavaca = prodavciPoNisi[k].size;
    statNiseKes = { prodavaca: prodavciUkupno.rows[0].broj, proizvoda: proizvodaUkupno, nise };
    statNiseKesVreme = Date.now();
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(statNiseKes);
  } catch (err) {
    console.error('Statistika niša greška:', err.message);
    res.status(500).json({ error: 'Greška na serveru' });
  }
});
// =====================================

// Beleži klik na broj telefona prodavca (signal namere kupovine)
app.post('/prijavi-klik-telefon', async (req, res) => {
  const { prodavac_id } = req.body;
  if (!prodavac_id) return res.status(400).json({ error: 'Nedostaje prodavac_id' });
  try {
    await pool.query('INSERT INTO klikovi_telefon (prodavac_id) VALUES ($1)', [prodavac_id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Klik na telefon greška:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/register', async (req, res) => {
  const { ime, email, lozinka, telefon, lokacija, nise, opis, instagram, facebook, saglasnost } = req.body;
  let mrezeIg = null, mrezeFb = null;
  try {
    mrezeIg = normalizujMrezu(instagram, 'instagram');
    mrezeFb = normalizujMrezu(facebook, 'facebook');
  } catch (e) { return res.status(400).json({ error: e.message }); }
  if (!ime || !email || !lozinka || !telefon || !lokacija) return res.status(400).json({ error: 'Sva obavezna polja moraju biti popunjena' });
  try {
    const hashedPassword = await bcrypt.hash(lozinka, 10);
    const result = await pool.query(
      `INSERT INTO users (ime, email, password, telefon, lokacija, nise, opis, tip) VALUES ($1, $2, $3, $4, $5, $6, $7, 'prodavac') RETURNING id`,
      [ime, email, hashedPassword, telefon, lokacija, JSON.stringify(nise || []), opis || null]
    );
    const userId = result.rows[0].id;
    const token = jwt.sign({ userId, email, tip: 'prodavac' }, JWT_SECRET, { expiresIn: '90d' });
    try {
      if (mrezeIg || mrezeFb || saglasnost === true) {
        await pool.query(
          `UPDATE users SET instagram = $1, facebook = $2, mreze_odgovor = $3::boolean,
             saglasnost_objave = $4::boolean,
             saglasnost_vreme = CASE WHEN $4::boolean THEN NOW() ELSE NULL END
           WHERE id = $5`,
          [mrezeIg, mrezeFb, !!(mrezeIg || mrezeFb), saglasnost === true, userId]
        );
      }
    } catch (e) { console.error('Mreže pri registraciji:', e.message); }
    res.status(201).json({ message: 'Registracija uspešna', token, user: { id: userId, ime, email, tip: 'prodavac' } });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Email već postoji' });
    console.error(err);
    res.status(500).json({ error: 'Greška na serveru' });
  }
});

app.post('/register-kupac', async (req, res) => {
  const { ime, email, lozinka, telefon, lokacija } = req.body;
  if (!ime || !email || !lozinka) return res.status(400).json({ error: 'Ime, email i lozinka su obavezni' });
  try {
    const hashedPassword = await bcrypt.hash(lozinka, 10);
    const result = await pool.query(
      `INSERT INTO users (ime, email, password, telefon, lokacija, nise, opis, tip) VALUES ($1, $2, $3, $4, $5, '[]', null, 'kupac') RETURNING id`,
      [ime, email, hashedPassword, telefon || null, lokacija || null]
    );
    const userId = result.rows[0].id;
    const token = jwt.sign({ userId, email, tip: 'kupac' }, JWT_SECRET, { expiresIn: '90d' });
    res.status(201).json({ message: 'Registracija kupca uspešna', token, user: { id: userId, ime, email, tip: 'kupac' } });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Email već postoji' });
    console.error(err);
    res.status(500).json({ error: 'Greška na serveru' });
  }
});

// ===== REGISTRACIJA OGLAŠIVAČA (nalog samo za oglasnik, tip 'oglasivac') =====
// Takav korisnik se ne pojavljuje u listi prodavaca, na mapi, ni u broju kupaca.
const regPokusaji = new Map();
setInterval(() => regPokusaji.clear(), 60 * 60 * 1000);
function regDozvoljeno(ip) {
  const lista = (regPokusaji.get(ip) || []);
  if (lista.length >= 5) return false;   // najviše 5 registracija po adresi na sat
  lista.push(Date.now()); regPokusaji.set(ip, lista);
  return true;
}

app.post('/register-oglasivac', async (req, res) => {
  try {
    const b = req.body || {};
    // skriveno polje koje popunjavaju samo botovi: lažan uspeh, ništa se ne upisuje
    if (b.website) return res.status(201).json({ message: 'Registracija uspešna' });
    const ip = (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim();
    if (!regDozvoljeno(ip)) return res.status(429).json({ error: 'Previše pokušaja registracije. Pokušajte ponovo kasnije.' });

    const ime = (b.ime || '').toString().trim();
    const email = (b.email || '').toString().trim().toLowerCase();
    const telefon = (b.telefon || '').toString().trim();
    const lozinka = (b.lozinka || '').toString();
    if (ime.length < 2 || ime.length > 60) return res.status(400).json({ error: 'Unesite ime (2-60 karaktera)' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Email adresa nije ispravna' });
    if (telefon.length < 6 || telefon.length > 30) return res.status(400).json({ error: 'Unesite ispravan broj telefona' });
    if (lozinka.length < 6) return res.status(400).json({ error: 'Lozinka mora imati najmanje 6 karaktera' });

    const hashedPassword = await bcrypt.hash(lozinka, 10);
    const result = await pool.query(
      `INSERT INTO users (ime, email, password, telefon, lokacija, nise, opis, tip) VALUES ($1, $2, $3, $4, null, '[]', null, 'oglasivac') RETURNING id`,
      [ime, email, hashedPassword, telefon]
    );
    const userId = result.rows[0].id;
    const token = jwt.sign({ userId, email, tip: 'oglasivac' }, JWT_SECRET, { expiresIn: '90d' });
    res.status(201).json({ message: 'Registracija uspešna', token, user: { id: userId, ime, email, tip: 'oglasivac' } });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Nalog sa ovim emailom već postoji. Prijavite se.' });
    console.error('Registracija oglašivača greška:', err.message);
    res.status(500).json({ error: 'Greška na serveru' });
  }
});

app.post('/login', async (req, res) => {
  const { email, lozinka } = req.body;
  if (!email || !lozinka) return res.status(400).json({ error: 'Email i lozinka su obavezni' });
  try {
    const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    const user = result.rows[0];
    if (!user) return res.status(401).json({ error: 'Pogrešan email ili lozinka' });
    const isMatch = await bcrypt.compare(lozinka, user.password);
    if (!isMatch) return res.status(401).json({ error: 'Pogrešan email ili lozinka' });
    const tip = user.tip || 'prodavac';
    const token = jwt.sign({ userId: user.id, email, tip }, JWT_SECRET, { expiresIn: '90d' });
    res.json({ message: 'Prijava uspešna', token, user: { id: user.id, ime: user.ime, email: user.email, telefon: user.telefon, lokacija: user.lokacija, opis: user.opis, nise: user.nise ? JSON.parse(user.nise) : [], tip, username: user.username || null } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška na serveru' });
  }
});

app.get('/profile', async (req, res) => {
  const { userId } = req.query;
  const authHeader = req.headers.authorization;
  let token = null;
  if (authHeader && authHeader.startsWith('Bearer ')) token = authHeader.split(' ')[1];
  try {
    if (userId) {
      const result = await pool.query(`SELECT id, ime, email, telefon, lokacija, opis, nise, slika, cover_slika, tip, username, aktivan, created_at as "registeredAt" FROM users WHERE id = $1`, [userId]);
      const user = result.rows[0];
      if (!user) return res.status(404).json({ error: 'Korisnik nije pronađen' });
      return res.json({ ime: user.ime, email: user.email, telefon: user.telefon, lokacija: user.lokacija, opis: user.opis || '', nise: user.nise ? JSON.parse(user.nise) : [], slika: user.slika || '', coverSlika: user.cover_slika || '', tip: user.tip || 'prodavac', username: user.username || null, aktivan: user.aktivan !== false, registeredAt: user.registeredAt });
    }
    if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
    const decoded = jwt.verify(token, JWT_SECRET);
    const result = await pool.query('SELECT * FROM users WHERE id = $1', [decoded.userId]);
    const user = result.rows[0];
    if (!user) return res.status(404).json({ error: 'Korisnik nije pronađen' });
    res.json({ ime: user.ime, email: user.email, telefon: user.telefon, lokacija: user.lokacija, opis: user.opis || '', nise: user.nise ? JSON.parse(user.nise) : [], slika: user.slika || '', coverSlika: user.cover_slika || '', tip: user.tip || 'prodavac', username: user.username || null, aktivan: user.aktivan !== false, instagram: user.instagram || '', facebook: user.facebook || '', mrezeOdgovor: !!user.mreze_odgovor, saglasnostObjave: !!user.saglasnost_objave });
  } catch (err) {
    console.error(err);
    res.status(401).json({ error: 'Nevažeći token' });
  }
});

// ===== DRUŠTVENE MREŽE PRODAVCA (prozor na profilu) =====
app.post('/profile/mreze', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  let decoded;
  try { decoded = jwt.verify(token, JWT_SECRET); }
  catch (e) { return res.status(401).json({ error: 'Nevažeći token' }); }
  try {
    const b = req.body || {};
    let ig = null, fb = null;
    try {
      ig = normalizujMrezu(b.instagram, 'instagram');
      fb = normalizujMrezu(b.facebook, 'facebook');
    } catch (e) { return res.status(400).json({ error: e.message }); }
    const nemam = b.nemam === true;
    if (!ig && !fb && !nemam) {
      return res.status(400).json({ error: 'Upišite Instagram ili Facebook, ili označite "Nemam društvenu mrežu".' });
    }
    const saglasnost = b.saglasnost === true;
    await pool.query(
      `UPDATE users SET instagram = $1, facebook = $2, mreze_odgovor = TRUE,
         saglasnost_objave = $3::boolean,
         saglasnost_vreme = CASE WHEN $3::boolean THEN COALESCE(saglasnost_vreme, NOW()) ELSE NULL END
       WHERE id = $4`,
      [ig, fb, saglasnost, decoded.userId]
    );
    res.json({ message: 'Sačuvano', instagram: ig, facebook: fb });
  } catch (err) {
    console.error('Mreže greška:', err.message);
    res.status(500).json({ error: 'Greška na serveru' });
  }
});
app.post('/profile/update', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const { ime, opis, telefon, lokacija, aktivan, slikaBase64, coverSlikaBase64 } = req.body;
    const polja = []; const vrednosti = []; let i = 1;
    if (ime !== undefined)      { polja.push(`ime = $${i++}`);      vrednosti.push(ime); }
    if (opis !== undefined)     { polja.push(`opis = $${i++}`);     vrednosti.push(opis); }
    if (telefon !== undefined)  { polja.push(`telefon = $${i++}`);  vrednosti.push(telefon); }
    if (lokacija !== undefined) { polja.push(`lokacija = $${i++}`); vrednosti.push(lokacija); }
    if (aktivan !== undefined)  { polja.push(`aktivan = $${i++}`);  vrednosti.push(aktivan); }
    if (slikaBase64 !== undefined) { const slikaUrl = await uploadSlika(slikaBase64); polja.push(`slika = $${i++}`); vrednosti.push(slikaUrl); }
    if (coverSlikaBase64 !== undefined) { const coverUrl = await uploadSlika(coverSlikaBase64); polja.push(`cover_slika = $${i++}`); vrednosti.push(coverUrl); }
    if (polja.length === 0) return res.status(400).json({ error: 'Nema podataka za izmenu' });
    vrednosti.push(decoded.userId);
    await pool.query(`UPDATE users SET ${polja.join(', ')} WHERE id = $${i}`, vrednosti);
    res.json({ message: 'Profil uspešno izmenjen!' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška pri izmeni profila' });
  }
});

app.post('/upload-video', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    jwt.verify(token, JWT_SECRET);
    const { videoBase64 } = req.body;
    if (!videoBase64) return res.status(400).json({ error: 'Nema video fajla' });
    const result = await cloudinary.uploader.upload(videoBase64, { resource_type: 'video', folder: 'lokalni-plodovi', transformation: [{ duration: '30' }, { quality: 'auto:low' }, { width: 720, crop: 'limit' }] });
    res.json({ url: result.secure_url });
  } catch (err) {
    console.error('Cloudinary greška:', err);
    res.status(500).json({ error: 'Greška pri uploadu videa' });
  }
});

// ===== PROMENA SOPSTVENE LOZINKE =====
app.post('/promeni-lozinku', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const { trenutnaLozinka, novaLozinka } = req.body;
    if (!trenutnaLozinka || !novaLozinka) return res.status(400).json({ error: 'Unesite trenutnu i novu lozinku' });
    if (novaLozinka.length < 6) return res.status(400).json({ error: 'Nova lozinka mora imati najmanje 6 karaktera' });
    const result = await pool.query('SELECT password FROM users WHERE id = $1', [decoded.userId]);
    const user = result.rows[0];
    if (!user) return res.status(404).json({ error: 'Korisnik nije pronađen' });
    const isMatch = await bcrypt.compare(trenutnaLozinka, user.password);
    if (!isMatch) return res.status(401).json({ error: 'Trenutna lozinka nije tačna' });
    const hashedPassword = await bcrypt.hash(novaLozinka, 10);
    await pool.query('UPDATE users SET password = $1 WHERE id = $2', [hashedPassword, decoded.userId]);
    res.json({ message: 'Lozinka uspešno promenjena!' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška pri promeni lozinke' });
  }
});

// ===== ZABORAVLJENA LOZINKA (link za novu lozinku stiže na email, važi 1 sat) =====
// Važi za sve tipove naloga (prodavac, kupac, oglašivač).
// 1) POST /zaboravljena-lozinka  { email }              -> šalje mejl sa linkom
// 2) POST /nova-lozinka          { token, novaLozinka } -> postavlja novu lozinku
const cryptoReset = require('crypto');
const RESET_VAZI_MINUTA = 60;
const RESET_STRANICA = 'https://lokalniplodovi.rs/nova-lozinka.html';

const resetPokusaji = new Map();
setInterval(() => resetPokusaji.clear(), 60 * 60 * 1000);
function resetDozvoljeno(kljuc, max) {
  const lista = resetPokusaji.get(kljuc) || [];
  if (lista.length >= max) return false;
  lista.push(Date.now()); resetPokusaji.set(kljuc, lista);
  return true;
}

function hashResetTokena(token) {
  return cryptoReset.createHash('sha256').update(token).digest('hex');
}

function resetIp(req) {
  return (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim();
}

// Radi u pozadini (posle odgovora korisniku), da vreme odgovora ne otkriva da li nalog postoji
async function posaljiResetMejl(email) {
  const r = await pool.query('SELECT id, ime, email FROM users WHERE LOWER(email) = $1 LIMIT 1', [email]);
  const user = r.rows[0];
  if (!user) return;
  // stari neiskorišćeni linkovi ovog korisnika i svi istekli se brišu
  await pool.query('DELETE FROM reset_tokeni WHERE user_id = $1 OR expires_at < NOW()', [user.id]);
  const token = cryptoReset.randomBytes(32).toString('hex');
  await pool.query(
    `INSERT INTO reset_tokeni (user_id, token_hash, expires_at) VALUES ($1, $2, NOW() + make_interval(mins => $3::int))`,
    [user.id, hashResetTokena(token), RESET_VAZI_MINUTA]
  );
  const link = `${RESET_STRANICA}?token=${token}`;
  const imeBezbedno = escapeHtmlStat(user.ime || '');
  await brevoPosaljiMejl(
    user.email,
    '🔑 Nova lozinka za LokalniPlodovi',
    `<div style="font-family:Arial,sans-serif;max-width:500px;margin:0 auto;padding:20px;">
      <h2 style="color:#2e7d32;">🌿 LokalniPlodovi</h2>
      <p>Pozdrav <strong>${imeBezbedno}</strong>,</p>
      <p>Primili smo zahtev za postavljanje nove lozinke. Kliknite na dugme ispod da je izaberete. Link važi ${RESET_VAZI_MINUTA} minuta i može da se iskoristi samo jednom.</p>
      <a href="${link}" style="display:inline-block;background:#2e7d32;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;margin-top:10px;">Postavi novu lozinku</a>
      <p style="color:#666;font-size:13px;margin-top:20px;">Ako dugme ne radi, kopirajte ovaj link u pregledač:<br>${link}</p>
      <p style="color:#666;font-size:13px;">Ako niste vi tražili promenu lozinke, slobodno ignorišite ovaj mejl. Vaša lozinka ostaje ista.</p>
      <p style="color:#999;font-size:12px;margin-top:30px;">LokalniPlodovi • lokalniplodovi.rs</p>
    </div>`
  );
  console.log('✅ Reset lozinke poslat na:', user.email);
}

app.post('/zaboravljena-lozinka', async (req, res) => {
  try {
    const email = ((req.body || {}).email || '').toString().trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Email adresa nije ispravna' });
    // ograničenje: najviše 10 zahteva po IP adresi i 3 po email adresi na sat
    if (!resetDozvoljeno('ip:' + resetIp(req), 10) || !resetDozvoljeno('mail:' + email, 3)) {
      return res.status(429).json({ error: 'Previše pokušaja. Pokušajte ponovo za sat vremena.' });
    }
    // uvek isti odgovor, bez obzira da li nalog postoji
    res.json({ message: 'Ako nalog sa tom email adresom postoji, poslali smo mejl sa linkom za novu lozinku.' });
    posaljiResetMejl(email).catch(e => console.error('Reset lozinke greška:', e.message));
  } catch (err) {
    console.error('Zaboravljena lozinka greška:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Greška na serveru' });
  }
});

app.post('/nova-lozinka', async (req, res) => {
  try {
    const b = req.body || {};
    const token = (b.token || '').toString().trim();
    const novaLozinka = (b.novaLozinka || '').toString();
    if (!resetDozvoljeno('nova:' + resetIp(req), 20)) return res.status(429).json({ error: 'Previše pokušaja. Pokušajte ponovo kasnije.' });
    if (!/^[a-f0-9]{64}$/.test(token)) return res.status(400).json({ error: 'Link nije ispravan ili je istekao. Zatražite novi.' });
    if (novaLozinka.length < 6) return res.status(400).json({ error: 'Nova lozinka mora imati najmanje 6 karaktera' });
    // jednokratno: link se troši u istom koraku u kom se proverava
    const r = await pool.query(
      'DELETE FROM reset_tokeni WHERE token_hash = $1 AND expires_at > NOW() RETURNING user_id',
      [hashResetTokena(token)]
    );
    if (!r.rows[0]) return res.status(400).json({ error: 'Link nije ispravan ili je istekao. Zatražite novi.' });
    const userId = r.rows[0].user_id;
    const hashedPassword = await bcrypt.hash(novaLozinka, 10);
    await pool.query('UPDATE users SET password = $1 WHERE id = $2', [hashedPassword, userId]);
    await pool.query('DELETE FROM reset_tokeni WHERE user_id = $1', [userId]);
    res.json({ message: 'Lozinka je uspešno promenjena! Sada se možete prijaviti.' });
  } catch (err) {
    console.error('Nova lozinka greška:', err.message);
    res.status(500).json({ error: 'Greška na serveru' });
  }
});
// ===== KRAJ: ZABORAVLJENA LOZINKA =====

app.post('/objavi-novost', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const { tekst, slikaBase64, videoUrl } = req.body;
    if (!tekst || tekst.trim() === '') return res.status(400).json({ error: 'Tekst objave ne može biti prazan' });
    const slikaUrl = await uploadSlika(slikaBase64);
    const result = await pool.query(`INSERT INTO objave ("userId", tekst, slika, video) VALUES ($1, $2, $3, $4) RETURNING id`, [decoded.userId, tekst.trim(), slikaUrl || null, videoUrl || null]);
    res.json({ message: 'Objava uspešno dodata!', objavaId: result.rows[0].id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška na serveru' });
  }
});

app.get('/moje-objave', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(`SELECT id, tekst, slika, video, created_at FROM objave WHERE "userId" = $1 ORDER BY created_at DESC`, [decoded.userId]);
    res.json(result.rows);
  } catch (err) { res.status(401).json({ error: 'Nevažeći token' }); }
});

app.delete('/objava/:id', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const check = await pool.query('SELECT "userId" FROM objave WHERE id = $1', [req.params.id]);
    if (!check.rows[0]) return res.status(404).json({ error: 'Objava nije pronađena' });
    if (check.rows[0].userId !== decoded.userId) return res.status(403).json({ error: 'Nemate dozvolu' });
    await pool.query('DELETE FROM objave WHERE id = $1', [req.params.id]);
    res.json({ message: 'Objava uspešno obrisana' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška pri brisanju' });
  }
});

app.get('/svi-prodavci', async (req, res) => {
  try {
    const result = await pool.query(`SELECT id, ime, opis, slika, lokacija, nise, username FROM users WHERE (tip = 'prodavac' OR tip IS NULL) AND aktivan IS NOT FALSE ORDER BY ime ASC`);
    const prodavci = result.rows.map(row => {
      let niseParsed = [];
      try { niseParsed = row.nise ? JSON.parse(row.nise) : []; } catch (e) {}
      // Stare base64 slike (data:image/...) su ogromne — ne šalju se u listi,
      // samo Cloudinary linkovi (http...). Ovo drastično smanjuje veličinu odgovora.
      const slika = (row.slika && row.slika.startsWith('data:')) ? '' : (row.slika || '');
      return { id: row.id, ime: row.ime || 'Bez imena', opis: row.opis || 'Porodična proizvodnja svežih domaćih proizvoda.', slika, lokacija: row.lokacija || 'Lokacija nije navedena', nise: niseParsed, username: row.username || null };
    });
    res.json(prodavci);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška u bazi: ' + err.message });
  }
});

// ===== PRETRAGA (proizvodi + prodavci) =====
app.get('/pretraga', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ proizvodi: [], prodavci: [] });
  try {
    const proizvodiResult = await pool.query(
      `SELECT p.*, u.ime as "prodavacIme", u.lokacija as "prodavacLokacija"
       FROM proizvodi p JOIN users u ON p."userId" = u.id
       WHERE p.naziv ILIKE $1 AND u.aktivan IS NOT FALSE
       ORDER BY p.created_at DESC LIMIT 30`,
      [`%${q}%`]
    );
    const prodavciResult = await pool.query(
      `SELECT id, ime, opis, slika, lokacija, nise, username
       FROM users
       WHERE (tip = 'prodavac' OR tip IS NULL) AND aktivan IS NOT FALSE
         AND (ime ILIKE $1 OR lokacija ILIKE $1)
       ORDER BY ime ASC LIMIT 30`,
      [`%${q}%`]
    );
    const prodavci = prodavciResult.rows.map(row => {
      let niseParsed = [];
      try { niseParsed = row.nise ? JSON.parse(row.nise) : []; } catch (e) {}
      return { id: row.id, ime: row.ime || 'Bez imena', opis: row.opis || '', slika: row.slika || '', lokacija: row.lokacija || '', nise: niseParsed, username: row.username || null };
    });
    res.json({ proizvodi: proizvodiResult.rows, prodavci });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška pri pretrazi' });
  }
});

app.post('/dodaj-proizvod', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const { naziv, cena, kolicina, glavnaNisa, podnisa, opis, slikaBase64 } = req.body;
    if (!naziv || !cena || !kolicina || !glavnaNisa) return res.status(400).json({ error: 'Obavezna polja nisu popunjena' });
    const slikaUrl = await uploadSlika(slikaBase64);
    const result = await pool.query(`INSERT INTO proizvodi ("userId", naziv, opis, cena, kolicina, "glavnaNisa", podnisa, slika) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`, [decoded.userId, naziv, opis || null, cena, kolicina, glavnaNisa, podnisa || null, slikaUrl || null]);
    res.status(201).json({ message: 'Proizvod uspešno izložen na pijac!', proizvodId: result.rows[0].id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška pri dodavanju proizvoda' });
  }
});

// Uvoz više proizvoda odjednom (iz Excel/CSV fajla koji je prodavac otpremio na frontend-u).
// Frontend parsira fajl u niz { naziv, cena, kolicina, opis, podnisa } i šalje ovde,
// zajedno sa zajedničkom glavnaNisa za ceo uvoz. Slike se dodaju posle, ručno, po proizvodu.
app.post('/uvoz-proizvoda', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
 const VALIDNE_NISE = ['Voće', 'Povrće', 'Mlečni proizvodi', 'Meso', 'Med', 'Jaja', 'Bilje i Zdravlje', 'Domaća radinost', 'Orašasti plodovi'];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const { proizvodi, glavnaNisa } = req.body;
    const zajednickaNisa = (glavnaNisa || '').toString().trim();
    if (!Array.isArray(proizvodi) || proizvodi.length === 0) return res.status(400).json({ error: 'Nema proizvoda za uvoz' });
    if (proizvodi.length > 300) return res.status(400).json({ error: 'Previše redova odjednom (maksimalno 300 po uvozu)' });
    if (!zajednickaNisa || !VALIDNE_NISE.includes(zajednickaNisa)) return res.status(400).json({ error: 'Glavna niša nije izabrana ili nije prepoznata' });

    let uvezeno = 0;
    const greske = [];
    for (let i = 0; i < proizvodi.length; i++) {
      const p = proizvodi[i];
      const naziv = (p.naziv || '').toString().trim();
      const cena = parseFloat(p.cena);
      const kolicina = parseFloat(p.kolicina);
      if (!naziv || isNaN(cena) || isNaN(kolicina)) {
        greske.push(`Red ${i + 2}: nedostaje naziv, cena ili količina`);
        continue;
      }
      try {
        await pool.query(
          `INSERT INTO proizvodi ("userId", naziv, opis, cena, kolicina, "glavnaNisa", podnisa, slika) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [decoded.userId, naziv, (p.opis || '').toString().trim() || null, cena, kolicina, zajednickaNisa, (p.podnisa || '').toString().trim() || null, null]
        );
        uvezeno++;
      } catch (e) {
        greske.push(`Red ${i + 2}: greška pri čuvanju (${e.message})`);
      }
    }
    res.status(201).json({ message: `Uvezeno ${uvezeno} od ${proizvodi.length} proizvoda`, uvezeno, ukupno: proizvodi.length, greske });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška pri uvozu proizvoda' });
  }
});

app.get('/proizvodi', async (req, res) => {
  const { glavnaNisa, podnisa, userId } = req.query;
  try {
    let sql = `SELECT p.*, u.ime as "prodavacIme", u.lokacija as "prodavacLokacija" FROM proizvodi p JOIN users u ON p."userId" = u.id WHERE 1=1`;
    const params = []; let i = 1;
    if (glavnaNisa) { sql += ` AND p."glavnaNisa" = $${i++}`; params.push(glavnaNisa); }
    if (podnisa)    { sql += ` AND LOWER(p.podnisa) = LOWER($${i++})`; params.push(podnisa); }
    if (userId)     { sql += ` AND p."userId" = $${i++}`; params.push(userId); }
    else            { sql += ` AND u.aktivan IS NOT FALSE`; }
    // Kad se gleda tezga jednog prodavca, poštuje se redosled koji je sam zadao (NULL ide na kraj,
    // a među njima ostaje stari redosled po datumu). Za sve ostale liste ništa se ne menja.
    if (userId) sql += ` ORDER BY p.redosled ASC NULLS LAST, p.created_at DESC`;
    else        sql += ` ORDER BY p.created_at DESC`;
    const result = await pool.query(sql, params);
    // Stare base64 slike (data:image/...) su ogromne — ne šalju se u listi,
    // samo Cloudinary linkovi (http...). Drastično smanjuje veličinu odgovora.
    const proizvodi = result.rows.map(row => {
      if (row.slika && row.slika.startsWith('data:')) row.slika = '';
      return row;
    });
    res.json(proizvodi);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška pri učitavanju proizvoda' });
  }
});

app.put('/proizvod/:id', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const { naziv, cena, kolicina, opis, slikaBase64 } = req.body;
    if (!naziv || !cena || !kolicina) return res.status(400).json({ error: 'Obavezna polja nisu popunjena' });
    const check = await pool.query('SELECT "userId" FROM proizvodi WHERE id = $1', [req.params.id]);
    if (!check.rows[0]) return res.status(404).json({ error: 'Proizvod nije pronađen' });
    if (check.rows[0].userId !== decoded.userId) return res.status(403).json({ error: 'Nemate dozvolu' });

    if (slikaBase64 !== undefined) {
      // Ako je poslato prazno, briše sliku; inače otpremi novu na Cloudinary i sačuvaj novi link.
      const novaSlika = slikaBase64 ? await uploadSlika(slikaBase64) : null;
      await pool.query(`UPDATE proizvodi SET naziv=$1, cena=$2, kolicina=$3, opis=$4, slika=$5 WHERE id=$6`, [naziv, cena, kolicina, opis || null, novaSlika, req.params.id]);
    } else {
      await pool.query(`UPDATE proizvodi SET naziv=$1, cena=$2, kolicina=$3, opis=$4 WHERE id=$5`, [naziv, cena, kolicina, opis || null, req.params.id]);
    }
    res.json({ message: 'Proizvod uspešno izmenjen!' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška pri izmeni proizvoda' });
  }
});

// Čuva redosled proizvoda na tezgi. Frontend šalje { redosled: [id1, id2, id3, ...] }
// u željenom poretku. Menjaju se samo proizvodi koji pripadaju prijavljenom prodavcu.
app.put('/proizvodi-redosled', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const { redosled } = req.body;
    if (!Array.isArray(redosled) || redosled.length === 0) return res.status(400).json({ error: 'Nema redosleda za čuvanje' });
    if (redosled.length > 500) return res.status(400).json({ error: 'Previše proizvoda odjednom' });
    const ids = redosled.map(x => parseInt(x)).filter(x => Number.isInteger(x));
    if (ids.length !== redosled.length) return res.status(400).json({ error: 'Neispravan redosled' });
    await pool.query(
      `UPDATE proizvodi SET redosled = v.pozicija
       FROM (SELECT t.id, (t.ord - 1)::int AS pozicija FROM unnest($1::int[]) WITH ORDINALITY AS t(id, ord)) v
       WHERE proizvodi.id = v.id AND proizvodi."userId" = $2`,
      [ids, decoded.userId]
    );
    res.json({ message: 'Redosled sačuvan' });
  } catch (err) {
    console.error('Redosled greška:', err);
    res.status(500).json({ error: 'Greška pri čuvanju redosleda' });
  }
});

app.delete('/proizvod/:id', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const check = await pool.query('SELECT "userId" FROM proizvodi WHERE id = $1', [req.params.id]);
    if (!check.rows[0]) return res.status(404).json({ error: 'Proizvod nije pronađen' });
    if (check.rows[0].userId !== decoded.userId) return res.status(403).json({ error: 'Nemate dozvolu' });
    await pool.query('DELETE FROM proizvodi WHERE id = $1', [req.params.id]);
    res.json({ message: 'Proizvod uspešno obrisan' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška pri brisanju' });
  }
});

app.get('/prodavci-mapa', async (req, res) => {
  try {
    const result = await pool.query(`SELECT id, ime, opis, slika, lokacija, nise, lat, lng FROM users WHERE (tip = 'prodavac' OR tip IS NULL) AND aktivan IS NOT FALSE ORDER BY ime ASC`);
    const prodavci = [];
    for (const row of result.rows) {
      let niseParsed = [];
      try { niseParsed = row.nise ? JSON.parse(row.nise) : []; } catch (e) {}
      if (row.lat && row.lng) {
        const slika = (row.slika && row.slika.startsWith('data:')) ? '' : (row.slika || '');
        prodavci.push({ id: row.id, ime: row.ime || 'Bez imena', opis: row.opis || 'Domaći proizvodi', slika, lokacija: row.lokacija || '', nise: niseParsed, lat: parseFloat(row.lat), lng: parseFloat(row.lng) });
        continue;
      }
      if (!row.lokacija) continue;
      try {
        const varijante = [row.lokacija, row.lokacija.split(',')[0].trim(), row.lokacija.split(' ').slice(0, 3).join(' '), row.lokacija.split(' ')[0].trim()];
        let koordinate = null;
        for (const v of varijante) {
          await new Promise(r => setTimeout(r, 1100));
          const geoResponse = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(v)}&format=json&limit=1&countrycodes=rs`, { headers: { 'User-Agent': 'LokalniPlodovi/1.0' } });
          const geoData = await geoResponse.json();
          if (geoData.length > 0) { koordinate = { lat: parseFloat(geoData[0].lat), lng: parseFloat(geoData[0].lon) }; break; }
        }
        if (koordinate) {
          await pool.query(`UPDATE users SET lat = $1, lng = $2 WHERE id = $3`, [koordinate.lat, koordinate.lng, row.id]);
          const slika = (row.slika && row.slika.startsWith('data:')) ? '' : (row.slika || '');
          prodavci.push({ id: row.id, ime: row.ime || 'Bez imena', opis: row.opis || 'Domaći proizvodi', slika, lokacija: row.lokacija || '', nise: niseParsed, lat: koordinate.lat, lng: koordinate.lng });
        }
      } catch (e) { console.log('Geocoding greška za:', row.lokacija); }
    }
    res.json(prodavci);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška: ' + err.message });
  }
});

function adminAuth(req, res, next) {
  const lozinka = req.headers['x-admin-password'];
  if (lozinka !== process.env.ADMIN_PASSWORD) return res.status(401).json({ error: 'Neovlašćen pristup' });
  next();
}

// ===== MIGRACIJA: prebacuje stare base64 slike na Cloudinary, tiho, bez znanja prodavaca =====
// Radi u malim grupama (limit po pozivu) da ne preoptereti server memorijski.
app.post('/admin/migriraj-slike', adminAuth, async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 3, 10);
  const izvestaj = { users_slika: 0, users_cover: 0, proizvodi_slika: 0, greske: [] };
  try {
    // users.slika
    const korisniciSlika = await pool.query(`SELECT id, slika FROM users WHERE slika LIKE 'data:%' LIMIT $1`, [limit]);
    for (const row of korisniciSlika.rows) {
      try {
        const noviUrl = await uploadSlika(row.slika);
        await pool.query('UPDATE users SET slika = $1 WHERE id = $2', [noviUrl, row.id]);
        izvestaj.users_slika++;
      } catch (e) { izvestaj.greske.push(`users.slika #${row.id}: ${e.message}`); }
    }

    // users.cover_slika
    const korisniciCover = await pool.query(`SELECT id, cover_slika FROM users WHERE cover_slika LIKE 'data:%' LIMIT $1`, [limit]);
    for (const row of korisniciCover.rows) {
      try {
        const noviUrl = await uploadSlika(row.cover_slika);
        await pool.query('UPDATE users SET cover_slika = $1 WHERE id = $2', [noviUrl, row.id]);
        izvestaj.users_cover++;
      } catch (e) { izvestaj.greske.push(`users.cover_slika #${row.id}: ${e.message}`); }
    }

    // proizvodi.slika
    const proizvodiSlika = await pool.query(`SELECT id, slika FROM proizvodi WHERE slika LIKE 'data:%' LIMIT $1`, [limit]);
    for (const row of proizvodiSlika.rows) {
      try {
        const noviUrl = await uploadSlika(row.slika);
        await pool.query('UPDATE proizvodi SET slika = $1 WHERE id = $2', [noviUrl, row.id]);
        izvestaj.proizvodi_slika++;
      } catch (e) { izvestaj.greske.push(`proizvodi.slika #${row.id}: ${e.message}`); }
    }

    // Da li ima još slika za sledeći poziv?
    const preostaloUsers = await pool.query(`SELECT COUNT(*) FROM users WHERE slika LIKE 'data:%' OR cover_slika LIKE 'data:%'`);
    const preostaloProizvodi = await pool.query(`SELECT COUNT(*) FROM proizvodi WHERE slika LIKE 'data:%'`);
    const preostalo = parseInt(preostaloUsers.rows[0].count) + parseInt(preostaloProizvodi.rows[0].count);

    res.json({ message: 'Grupa migrirana', preostalo, ...izvestaj });
  } catch (err) {
    console.error('Migracija greška:', err);
    res.status(500).json({ error: err.message, ...izvestaj });
  }
});

app.get('/admin/stats', adminAuth, async (req, res) => {
  try {
    const korisnici = await pool.query('SELECT COUNT(*) FROM users');
    const proizvodi = await pool.query('SELECT COUNT(*) FROM proizvodi');
    const objave = await pool.query('SELECT COUNT(*) FROM objave');
    const kupci = await pool.query("SELECT COUNT(*) FROM users WHERE tip = 'kupac'");
    const blogovi = await pool.query('SELECT COUNT(*) FROM blogovi');
    res.json({ korisnici: parseInt(korisnici.rows[0].count), proizvodi: parseInt(proizvodi.rows[0].count), objave: parseInt(objave.rows[0].count), kupci: parseInt(kupci.rows[0].count), blogovi: parseInt(blogovi.rows[0].count) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/admin/klikovi-telefon', adminAuth, async (req, res) => {
  try {
    const ukupno = await pool.query('SELECT COUNT(*) FROM klikovi_telefon');
    const poProdavcu = await pool.query(`SELECT prodavac_id, COUNT(*) as broj FROM klikovi_telefon GROUP BY prodavac_id`);
    res.json({ ukupno: parseInt(ukupno.rows[0].count), poProdavcu: poProdavcu.rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/admin/korisnici', adminAuth, async (req, res) => {
  try {
    const result = await pool.query(`SELECT id, ime, email, telefon, lokacija, nise, tip, username, created_at, slika, instagram, facebook, mreze_odgovor, saglasnost_objave FROM users ORDER BY created_at DESC`);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/admin/proizvodi', adminAuth, async (req, res) => {
  try {
    const result = await pool.query(`SELECT p.*, u.ime as "prodavacIme", u.email as "prodavacEmail" FROM proizvodi p JOIN users u ON p."userId" = u.id ORDER BY p.created_at DESC`);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/admin/objave', adminAuth, async (req, res) => {
  try {
    const result = await pool.query(`SELECT o.*, u.ime as "korisnikIme", u.email as "korisnikEmail" FROM objave o JOIN users u ON o."userId" = u.id ORDER BY o.created_at DESC`);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/admin/ocene', adminAuth, async (req, res) => {
  try {
    const result = await pool.query(`SELECT o.*, u1.ime as "odIme", u1.email as "odEmail", u2.ime as "zaIme", u2.email as "zaEmail" FROM ocene o JOIN users u1 ON o.od_user_id = u1.id JOIN users u2 ON o.za_user_id = u2.id ORDER BY o.created_at DESC`);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/admin/ocena/:id', adminAuth, async (req, res) => {
  try {
    await pool.query('DELETE FROM ocene WHERE id = $1', [req.params.id]);
    res.json({ message: 'Ocena obrisana' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/admin/objava/:id', adminAuth, async (req, res) => {
  try {
    await pool.query('DELETE FROM objave WHERE id = $1', [req.params.id]);
    res.json({ message: 'Objava obrisana' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/admin/inbox-status', adminAuth, async (req, res) => {
  try {
    const result = await pool.query(`SELECT u.id, u.ime, u.email, u.tip, COUNT(p.id) as ukupno_poruka, COUNT(CASE WHEN p.procitano = FALSE THEN 1 END) as neprocitane FROM users u LEFT JOIN poruke p ON p.ka_user_id = u.id GROUP BY u.id, u.ime, u.email, u.tip HAVING COUNT(p.id) > 0 ORDER BY neprocitane DESC, ukupno_poruka DESC`);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/admin/korisnik/:id', adminAuth, async (req, res) => {
  try {
    await pool.query('DELETE FROM proizvodi WHERE "userId" = $1', [req.params.id]);
    await pool.query('DELETE FROM objave WHERE "userId" = $1', [req.params.id]);
    await pool.query('DELETE FROM blogovi WHERE "userId" = $1', [req.params.id]);
    await pool.query('DELETE FROM oglasi WHERE user_id = $1', [req.params.id]);
    await pool.query('DELETE FROM poruke WHERE od_user_id = $1 OR ka_user_id = $1', [req.params.id]);
    await pool.query('DELETE FROM ocene WHERE od_user_id = $1 OR za_user_id = $1', [req.params.id]);
    await pool.query('DELETE FROM lista_zelja WHERE user_id = $1', [req.params.id]);
    await pool.query('DELETE FROM users WHERE id = $1', [req.params.id]);
    res.json({ message: 'Korisnik obrisan' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/admin/proizvod/:id', adminAuth, async (req, res) => {
  try {
    await pool.query('DELETE FROM lista_zelja WHERE proizvod_id = $1', [req.params.id]);
    await pool.query('DELETE FROM proizvodi WHERE id = $1', [req.params.id]);
    res.json({ message: 'Proizvod obrisan' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/admin/proizvod/:id', adminAuth, async (req, res) => {
  const { naziv, cena, kolicina, glavnaNisa, podnisa, opis, slika, slikaBase64 } = req.body;
  if (!naziv || cena === undefined || kolicina === undefined || !glavnaNisa) return res.status(400).json({ error: 'Naziv, cena, količina i niša su obavezni' });
  try {
    const check = await pool.query('SELECT id FROM proizvodi WHERE id = $1', [req.params.id]);
    if (!check.rows[0]) return res.status(404).json({ error: 'Proizvod nije pronađen' });
    const podnisaFinal = (podnisa && String(podnisa).trim()) ? String(podnisa).trim() : glavnaNisa;
    // Ako je poslata nova slika sa računara (base64), otpremi je na Cloudinary.
    // Inače koristi ono što je poslato u polju 'slika' (ručno unet link ili prazan string za brisanje).
    const finalnaSlika = slikaBase64 ? await uploadSlika(slikaBase64) : (slika === undefined ? null : slika);
    await pool.query(`UPDATE proizvodi SET naziv=$1, cena=$2, kolicina=$3, "glavnaNisa"=$4, podnisa=$5, opis=$6, slika=$7 WHERE id=$8`, [naziv, cena, kolicina, glavnaNisa, podnisaFinal, opis || null, finalnaSlika, req.params.id]);
    res.json({ message: 'Proizvod uspešno izmenjen!' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/admin/korisnik/:id', adminAuth, async (req, res) => {
  const { ime, telefon, lokacija, slika, cover_slika, email, nise } = req.body;
  try {
    const check = await pool.query('SELECT id FROM users WHERE id = $1', [req.params.id]);
    if (!check.rows[0]) return res.status(404).json({ error: 'Korisnik nije pronađen' });

    if (email !== undefined) {
      const emailTrim = String(email).trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailTrim)) {
        return res.status(400).json({ error: 'Email adresa nije validna (npr. nedostaje .com)' });
      }
      const emailZauzet = await pool.query('SELECT id FROM users WHERE email = $1 AND id != $2', [emailTrim, req.params.id]);
      if (emailZauzet.rows[0]) return res.status(400).json({ error: 'Taj email već koristi drugi korisnik' });
    }

    // Niše prodavca (cela lista se menja odjednom): niz tekstova, npr. ['Voće', 'Domaća radinost']
    let niseJson = null;
    if (nise !== undefined) {
      if (!Array.isArray(nise) || nise.length > 12 || nise.some(n => typeof n !== 'string' || !n.trim() || n.length > 60)) {
        return res.status(400).json({ error: 'Niše moraju biti lista tekstova (najviše 12)' });
      }
      niseJson = JSON.stringify(nise.map(n => n.trim()));
    }

    await pool.query(
      `UPDATE users SET
         ime = COALESCE($1, ime),
         telefon = COALESCE($2, telefon),
         lokacija = COALESCE($3, lokacija),
         slika = COALESCE($4, slika),
         cover_slika = COALESCE($5, cover_slika),
         email = COALESCE($6, email),
         nise = COALESCE($8, nise)
       WHERE id = $7`,
      [ime ?? null, telefon ?? null, lokacija ?? null, slika ?? null, cover_slika ?? null, email !== undefined ? String(email).trim() : null, req.params.id, niseJson]
    );
    res.json({ message: 'Korisnik uspešno izmenjen!' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/admin/set-koordinate/:id', adminAuth, async (req, res) => {
  const { lat, lng } = req.body;
  try {
    await pool.query(`UPDATE users SET lat = $1, lng = $2 WHERE id = $3`, [lat, lng, req.params.id]);
    res.json({ message: 'Koordinate postavljene!' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ===== ADMIN: RESET LOZINKE KORISNIKA =====
app.post('/admin/reset-lozinka/:id', adminAuth, async (req, res) => {
  const { novaLozinka } = req.body;
  if (!novaLozinka || novaLozinka.length < 6) return res.status(400).json({ error: 'Nova lozinka mora imati najmanje 6 karaktera' });
  try {
    const hashedPassword = await bcrypt.hash(novaLozinka, 10);
    const result = await pool.query(`UPDATE users SET password = $1 WHERE id = $2 RETURNING ime, email`, [hashedPassword, req.params.id]);
    if (!result.rows[0]) return res.status(404).json({ error: 'Korisnik nije pronađen' });
    res.json({ message: `Lozinka uspešno resetovana za ${result.rows[0].ime} (${result.rows[0].email})` });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/admin/set-username/:id', adminAuth, async (req, res) => {
  const { username } = req.body;
  if (!username) return res.status(400).json({ error: 'Username je obavezan' });
  try {
    await pool.query(`UPDATE users SET username = $1 WHERE id = $2`, [username, req.params.id]);
    res.json({ message: 'Username postavljen!', link: `https://lokalniplodovi.rs/p/${username}` });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Username već postoji' });
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/grupni-email', adminAuth, async (req, res) => {
  const { naslov, poruka, ciljnaGrupa, emailovi: emailListaIzZahteva } = req.body;
  if (!naslov || !poruka) return res.status(400).json({ error: 'Naslov i poruka su obavezni' });
  try {
    let emailovi;
    // Ako je poslata konkretna lista email adresa (npr. iz filtera "bez slike/proizvoda"
    // u tabu Prodavači), koristi nju direktno umesto da ponovo upituje bazu po grupi.
    if (Array.isArray(emailListaIzZahteva) && emailListaIzZahteva.length > 0) {
      emailovi = emailListaIzZahteva.filter(Boolean);
    } else {
      let sql = 'SELECT email FROM users WHERE 1=1';
      if (ciljnaGrupa === 'prodavci') sql += ` AND tip = 'prodavac'`;
      else if (ciljnaGrupa === 'kupci') sql += ` AND tip = 'kupac'`;
      const result = await pool.query(sql);
      emailovi = result.rows.map(r => r.email).filter(Boolean);
    }
    if (emailovi.length === 0) return res.status(400).json({ error: 'Nema korisnika za slanje' });
    // Odmah odgovori da izbegnemo 504 timeout; slanje ide u pozadini
    res.json({ message: `Slanje pokrenuto za ${emailovi.length} korisnika. Rezultat proveri u Railway Deploy Logs.` });

    posaljiGrupniEmail(emailovi, naslov, poruka).then(rezultati => {
      console.log(`📧 Grupni email završen — Uspešno: ${rezultati.uspesno}, Neuspešno: ${rezultati.neuspesno}`);
    }).catch(e => console.error('Grupni email greška:', e.message));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ===== OGLASNIK (oglasi iz poljoprivrede; svaki oglas sam ističe posle 30 dana) =====
const OGLASI_KATEGORIJE = ['Mašine i oprema', 'Zemljište i objekti', 'Životinje', 'Seme, sadnice i đubrivo', 'Usluge', 'Ostalo'];
const OGLAS_DANA = 30;
const OGLASI_MAX_PO_KORISNIKU = 10;

function oglasZaPrikaz(r, skratiOpis) {
  let slike = [];
  try { slike = JSON.parse(r.slike || '[]'); } catch (e) {}
  return {
    id: r.id, naslov: r.naslov,
    opis: skratiOpis ? (r.opis || '').slice(0, 160) : r.opis,
    kategorija: r.kategorija, cena: r.cena === null ? null : Number(r.cena),
    mesto: r.mesto, slike, istice: r.istice, created_at: r.created_at,
    istaknut: !!(r.istaknut_do && new Date(r.istaknut_do) > new Date()),
    autorIme: r.autorIme, korisnikId: r.user_id
  };
}

function oglasKorisnik(req) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return null;
  try { return jwt.verify(token, JWT_SECRET); } catch (e) { return null; }
}

app.get('/oglasi', async (req, res) => {
  try {
    const { kategorija, q, mesto } = req.query;
    const limit = Math.min(parseInt(req.query.limit) || 24, 48);
    const offset = Math.max(parseInt(req.query.offset) || 0, 0);
    let sql = `SELECT o.*, u.ime as "autorIme" FROM oglasi o JOIN users u ON o.user_id = u.id WHERE o.aktivan = TRUE AND o.istice > NOW()`;
    const params = []; let i = 1;
    if (kategorija && OGLASI_KATEGORIJE.includes(kategorija)) { sql += ` AND o.kategorija = $${i++}`; params.push(kategorija); }
    if (q && q.trim()) { sql += ` AND (o.naslov ILIKE $${i} OR o.opis ILIKE $${i})`; params.push(`%${q.trim()}%`); i++; }
    if (mesto && mesto.trim()) { sql += ` AND o.mesto ILIKE $${i++}`; params.push(`%${mesto.trim()}%`); }
    sql += ` ORDER BY (o.istaknut_do IS NOT NULL AND o.istaknut_do > NOW()) DESC, o.created_at DESC LIMIT $${i++} OFFSET $${i++}`;
    params.push(limit + 1, offset);
    const r = await pool.query(sql, params);
    res.json({ oglasi: r.rows.slice(0, limit).map(x => oglasZaPrikaz(x, true)), imaJos: r.rows.length > limit });
  } catch (err) {
    console.error('Oglasi greška:', err.message);
    res.status(500).json({ error: 'Greška pri učitavanju oglasa' });
  }
});

app.get('/moji-oglasi', async (req, res) => {
  const k = oglasKorisnik(req);
  if (!k) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const r = await pool.query(`SELECT o.*, u.ime as "autorIme" FROM oglasi o JOIN users u ON o.user_id = u.id WHERE o.user_id = $1 ORDER BY o.created_at DESC`, [k.userId]);
    res.json(r.rows.map(x => ({ ...oglasZaPrikaz(x, true), skinut: x.aktivan === false, istekao: new Date(x.istice) <= new Date() })));
  } catch (err) { res.status(500).json({ error: 'Greška na serveru' }); }
});

app.get('/oglasi/:id', async (req, res) => {
  try {
    const r = await pool.query(`SELECT o.*, u.ime as "autorIme" FROM oglasi o JOIN users u ON o.user_id = u.id WHERE o.id = $1 AND o.aktivan = TRUE AND o.istice > NOW()`, [parseInt(req.params.id) || 0]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Oglas nije pronađen ili je istekao' });
    res.json(oglasZaPrikaz(r.rows[0], false));
  } catch (err) { res.status(500).json({ error: 'Greška na serveru' }); }
});

// Telefon se ne šalje u listi, samo na klik (da ga ne mogu masovno pokupiti botovi)
app.get('/oglasi/:id/telefon', async (req, res) => {
  try {
    const r = await pool.query(`SELECT telefon FROM oglasi WHERE id = $1 AND aktivan = TRUE AND istice > NOW()`, [parseInt(req.params.id) || 0]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Oglas nije pronađen' });
    res.json({ telefon: r.rows[0].telefon });
  } catch (err) { res.status(500).json({ error: 'Greška na serveru' }); }
});

app.post('/oglasi', async (req, res) => {
  const k = oglasKorisnik(req);
  if (!k) return res.status(401).json({ error: 'Morate biti prijavljeni da biste postavili oglas' });
  try {
    const naslov = (req.body.naslov || '').toString().trim();
    const opis = (req.body.opis || '').toString().trim();
    const kategorija = (req.body.kategorija || '').toString().trim();
    const mesto = (req.body.mesto || '').toString().trim();
    const telefon = (req.body.telefon || '').toString().trim();
    let cena = null;
    if (req.body.cena !== null && req.body.cena !== undefined && req.body.cena !== '') {
      cena = parseFloat(req.body.cena);
      if (isNaN(cena) || cena < 0) return res.status(400).json({ error: 'Cena nije ispravna' });
    }
    if (naslov.length < 5 || naslov.length > 100) return res.status(400).json({ error: 'Naslov mora imati između 5 i 100 karaktera' });
    if (opis.length < 20 || opis.length > 3000) return res.status(400).json({ error: 'Opis mora imati između 20 i 3000 karaktera' });
    if (!OGLASI_KATEGORIJE.includes(kategorija)) return res.status(400).json({ error: 'Izaberite kategoriju' });
    if (!mesto || mesto.length > 80) return res.status(400).json({ error: 'Unesite mesto' });
    if (telefon.length < 6 || telefon.length > 30) return res.status(400).json({ error: 'Unesite ispravan broj telefona' });
    const slike = (Array.isArray(req.body.slike) ? req.body.slike : [])
      .filter(u => typeof u === 'string' && u.startsWith('https://res.cloudinary.com/')).slice(0, 3);

    const aktivnih = await pool.query(`SELECT COUNT(*) FROM oglasi WHERE user_id = $1 AND aktivan = TRUE AND istice > NOW()`, [k.userId]);
    if (parseInt(aktivnih.rows[0].count) >= OGLASI_MAX_PO_KORISNIKU) {
      return res.status(400).json({ error: `Možete imati najviše ${OGLASI_MAX_PO_KORISNIKU} aktivnih oglasa. Skinite one koji su prodati.` });
    }
    const r = await pool.query(
      `INSERT INTO oglasi (user_id, naslov, opis, kategorija, cena, mesto, telefon, slike, istice)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW() + make_interval(days => $9::int)) RETURNING id`,
      [k.userId, naslov, opis, kategorija, cena, mesto, telefon, JSON.stringify(slike), OGLAS_DANA]
    );
    res.status(201).json({ message: 'Oglas je objavljen!', id: r.rows[0].id });
  } catch (err) {
    console.error('Oglas greška:', err.message);
    res.status(500).json({ error: 'Greška pri objavljivanju oglasa' });
  }
});

app.delete('/oglasi/:id', async (req, res) => {
  const k = oglasKorisnik(req);
  if (!k) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const r = await pool.query(`DELETE FROM oglasi WHERE id = $1 AND user_id = $2`, [parseInt(req.params.id) || 0, k.userId]);
    if (r.rowCount === 0) return res.status(404).json({ error: 'Oglas nije pronađen' });
    res.json({ message: 'Oglas je skinut' });
  } catch (err) { res.status(500).json({ error: 'Greška na serveru' }); }
});

app.post('/oglasi/:id/obnovi', async (req, res) => {
  const k = oglasKorisnik(req);
  if (!k) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const r = await pool.query(`UPDATE oglasi SET istice = NOW() + make_interval(days => $3::int) WHERE id = $1 AND user_id = $2 RETURNING istice`, [parseInt(req.params.id) || 0, k.userId, OGLAS_DANA]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Oglas nije pronađen' });
    res.json({ message: `Oglas je obnovljen na još ${OGLAS_DANA} dana`, istice: r.rows[0].istice });
  } catch (err) { res.status(500).json({ error: 'Greška na serveru' }); }
});

app.post('/oglasi/:id/prijavi', async (req, res) => {
  try {
    await pool.query(`UPDATE oglasi SET prijave = prijave + 1 WHERE id = $1`, [parseInt(req.params.id) || 0]);
    res.json({ message: 'Hvala, pregledaćemo oglas.' });
  } catch (err) { res.status(500).json({ error: 'Greška na serveru' }); }
});

// ----- Admin -----
app.get('/admin/oglasi', adminAuth, async (req, res) => {
  try {
    const r = await pool.query(`SELECT o.*, u.ime as "autorIme", u.email as "autorEmail" FROM oglasi o JOIN users u ON o.user_id = u.id ORDER BY o.prijave DESC, o.created_at DESC`);
    res.json(r.rows.map(x => ({ ...oglasZaPrikaz(x, true), autorEmail: x.autorEmail, telefon: x.telefon, prijave: x.prijave, skinut: x.aktivan === false, istekao: new Date(x.istice) <= new Date(), istaknutDo: x.istaknut_do, zahtevIsticanja: x.istaknut_zahtev })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/admin/oglas/:id', adminAuth, async (req, res) => {
  try {
    await pool.query(`DELETE FROM oglasi WHERE id = $1`, [parseInt(req.params.id) || 0]);
    res.json({ message: 'Oglas obrisan' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/admin/oglas/:id/sakrij', adminAuth, async (req, res) => {
  try {
    await pool.query(`UPDATE oglasi SET aktivan = $2 WHERE id = $1`, [parseInt(req.params.id) || 0, req.body.sakrij === false]);
    res.json({ message: 'Status oglasa promenjen' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Posle uplate: istakni oglas na 15 dana (i produži istek ako bi oglas pre toga istekao)
app.post('/admin/oglas/:id/istakni', adminAuth, async (req, res) => {
  const dana = Math.min(parseInt(req.body.dana) || 15, 90);
  try {
    const r = await pool.query(
      `UPDATE oglasi SET
         istaknut_zahtev = NULL, istaknut_do = GREATEST(COALESCE(istaknut_do, NOW()), NOW()) + make_interval(days => $2::int),
         istice = GREATEST(istice, GREATEST(COALESCE(istaknut_do, NOW()), NOW()) + make_interval(days => $2::int))
       WHERE id = $1 RETURNING istaknut_do`,
      [parseInt(req.params.id) || 0, dana]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Oglas nije pronađen' });
    res.json({ message: `Oglas je istaknut do ${new Date(r.rows[0].istaknut_do).toLocaleDateString('sr-RS')}` });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Deljenje oglasa na Facebook-u: stranica sa OG podacima (naslov, cena, mesto, slika), pa preusmerenje na oglas.
// Telefon se ovde nikad ne prikazuje.
app.get('/oglas-share/:id', async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const oglasnikUrl = 'https://lokalniplodovi.rs/oglasnik.html';
  try {
    const r = await pool.query(`SELECT naslov, opis, kategorija, cena, mesto, slike FROM oglasi WHERE id = $1 AND aktivan = TRUE AND istice > NOW()`, [id]);
    if (!r.rows[0]) return res.redirect(oglasnikUrl);
    const o = r.rows[0];
    let slike = [];
    try { slike = JSON.parse(o.slike || '[]'); } catch (e) {}
    let slika = 'https://lokalniplodovi.rs/Oglasnik-hero.jpg';
    if (slike[0] && slike[0].startsWith('https://res.cloudinary.com/') && slike[0].includes('/upload/')) {
      slika = slike[0].replace('/upload/', '/upload/w_1200,h_630,c_fill,q_auto,f_jpg/');
    }
    const cenaTekst = (o.cena === null || o.cena === undefined) ? 'Po dogovoru' : Number(o.cena).toLocaleString('sr-RS') + ' RSD';
    const naslov = escapeHtmlStat(`${o.naslov} – ${cenaTekst}`);
    const opisOsnovni = `${o.kategorija} • ${o.mesto} • ${cenaTekst}. ${(o.opis || '').replace(/\s+/g, ' ')}`;
    const opis = escapeHtmlStat(opisOsnovni.substring(0, 200));
    const url = `${oglasnikUrl}#oglas-${id}`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html><html lang="sr"><head><meta charset="UTF-8"><meta property="og:title" content="${naslov}"><meta property="og:description" content="${opis}"><meta property="og:image" content="${slika}"><meta property="og:url" content="${url}"><meta property="og:type" content="website"><meta property="og:site_name" content="Oglasnik – LokalniPlodovi"><meta property="og:locale" content="sr_RS"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${naslov}"><meta name="twitter:description" content="${opis}"><meta name="twitter:image" content="${slika}"><title>${naslov}</title></head><body><p>Preusmeravanje na oglas...</p><script>window.location.href='${url}';</script></body></html>`);
  } catch (err) {
    console.error('Oglas share greška:', err.message);
    res.redirect(oglasnikUrl);
  }
});
// ===== KRAJ: OGLASNIK =====

// ===== BROJAČ KLIKOVA NA BANERE (Lokalni Plodovi <-> Oglasnik) =====
const BANERI = ['lp-u-oglasnik', 'oglasnik-u-lp'];

app.post('/baner-klik', async (req, res) => {
  try {
    const { baner, visitor_id } = req.body || {};
    if (!BANERI.includes(baner)) return res.status(400).json({ error: 'Nepoznat baner' });
    if (/bot|crawl|spider|slurp|preview|headless|lighthouse|curl|wget/i.test(req.headers['user-agent'] || '')) return res.json({ ok: true, brojano: false });
    const vid = (typeof visitor_id === 'string' && visitor_id.length >= 8 && visitor_id.length <= 64) ? visitor_id : null;
    // isti uređaj ne računa dvostruki klik (klik + auxclick) u roku od 10 sekundi
    const r = await pool.query(
      `INSERT INTO baner_klikovi (baner, visitor_id)
       SELECT $1::text, $2::text
       WHERE NOT EXISTS (SELECT 1 FROM baner_klikovi WHERE baner = $1::text AND visitor_id = $2::text AND created_at > NOW() - INTERVAL '10 seconds')`,
      [baner, vid]
    );
    res.json({ ok: true, brojano: r.rowCount > 0 });
  } catch (err) { res.status(500).json({ error: 'Greška na serveru' }); }
});

app.get('/admin/baner-klikovi', adminAuth, async (req, res) => {
  try {
    let dana = parseInt(req.query.dana); if (!dana || dana < 1) dana = 30; if (dana > 365) dana = 365;
    const period = await pool.query(`SELECT baner, COUNT(*)::int AS klikova, COUNT(DISTINCT visitor_id)::int AS posetilaca FROM baner_klikovi WHERE created_at > NOW() - make_interval(days => $1::int) GROUP BY baner`, [dana]);
    const svega = await pool.query(`SELECT baner, COUNT(*)::int AS klikova FROM baner_klikovi GROUP BY baner`);
    const poDanima = await pool.query(`SELECT created_at::date AS dan, baner, COUNT(*)::int AS klikova FROM baner_klikovi WHERE created_at > NOW() - make_interval(days => $1::int) GROUP BY dan, baner ORDER BY dan DESC`, [dana]);
    res.json({ dana, period: period.rows, svega: svega.rows, poDanima: poDanima.rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// ===== KRAJ: BROJAČ BANERA =====

// ===== ADMIN BLOG =====
app.get('/admin/blogovi', adminAuth, async (req, res) => {
  try {
    const result = await pool.query(`SELECT b.*, u.ime as "autorIme", u.email as "autorEmail" FROM blogovi b JOIN users u ON b."userId" = u.id ORDER BY b.created_at DESC`);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/admin/blog/:id', adminAuth, async (req, res) => {
  try {
    await pool.query('DELETE FROM blogovi WHERE id = $1', [req.params.id]);
    res.json({ message: 'Blog obrisan' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ===== OG META TAGOVI ZA DELJENJE PROFILA PRODAVCA =====
app.get('/prodavac-share/:id', async (req, res) => {
  try {
    const result = await pool.query(`SELECT ime, opis, slika, lokacija FROM users WHERE id = $1`, [req.params.id]);
    if (!result.rows[0]) return res.status(404).send('Profil nije pronađen');
    const u = result.rows[0];
    const ime = (u.ime || 'Prodavac').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const opisOsnovni = u.opis || `Domaći proizvodi direktno sa imanja${u.lokacija ? ' — ' + u.lokacija : ''}.`;
    const opis = opisOsnovni.substring(0, 160).replace(/\n/g, ' ').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const slika = (u.slika && u.slika.startsWith('http')) ? u.slika : 'https://lokalniplodovi.rs/og-slika.jpg';
    const url = `https://lokalniplodovi.rs/moj-profil.html?userId=${req.params.id}`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html><html lang="sr"><head><meta charset="UTF-8"><meta property="og:title" content="${ime} – LokalniPlodovi"><meta property="og:description" content="${opis}"><meta property="og:image" content="${slika}"><meta property="og:url" content="${url}"><meta property="og:type" content="profile"><meta property="og:site_name" content="LokalniPlodovi"><meta property="og:locale" content="sr_RS"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${ime} – LokalniPlodovi"><meta name="twitter:description" content="${opis}"><meta name="twitter:image" content="${slika}"><title>${ime} – LokalniPlodovi</title></head><body><p>Preusmeravanje na profil...</p><script>window.location.href='${url}';</script></body></html>`);
  } catch (err) {
    console.error('Prodavac share greška:', err);
    res.status(500).send('Greška na serveru');
  }
});

app.get('/proizvod-share/:id', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT p.naziv, p.cena, p.opis, p.slika, p."userId", u.ime as "prodavacIme", u.lokacija as "prodavacLokacija"
       FROM proizvodi p JOIN users u ON p."userId" = u.id WHERE p.id = $1`,
      [req.params.id]
    );
    if (!result.rows[0]) return res.status(404).send('Proizvod nije pronađen');
    const p = result.rows[0];
    const naziv = (p.naziv || 'Proizvod').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const opisOsnovni = p.opis || `${p.naziv} – ${p.cena} RSD, direktno od ${p.prodavacIme || 'lokalnog proizvođača'}${p.prodavacLokacija ? ' — ' + p.prodavacLokacija : ''}.`;
    const opis = opisOsnovni.substring(0, 160).replace(/\n/g, ' ').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const slika = (p.slika && p.slika.startsWith('http')) ? p.slika : 'https://lokalniplodovi.rs/og-slika.jpg';
    const url = `https://lokalniplodovi.rs/moj-profil.html?userId=${p.userId}`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html><html lang="sr"><head><meta charset="UTF-8"><meta property="og:title" content="${naziv} – ${p.cena} RSD | LokalniPlodovi"><meta property="og:description" content="${opis}"><meta property="og:image" content="${slika}"><meta property="og:url" content="${url}"><meta property="og:type" content="product"><meta property="og:site_name" content="LokalniPlodovi"><meta property="og:locale" content="sr_RS"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${naziv} – ${p.cena} RSD"><meta name="twitter:description" content="${opis}"><meta name="twitter:image" content="${slika}"><title>${naziv} – LokalniPlodovi</title></head><body><p>Preusmeravanje...</p><script>window.location.href='${url}';</script></body></html>`);
  } catch (err) {
    console.error('Proizvod share greška:', err);
    res.status(500).send('Greška na serveru');
  }
});

app.get('/objave/:userId', async (req, res) => {
  try {
    const result = await pool.query(`SELECT id, tekst, slika, video, created_at FROM objave WHERE "userId" = $1 ORDER BY created_at DESC`, [req.params.userId]);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/push/vapid-public-key', (req, res) => {
  res.json({ publicKey: process.env.VAPID_PUBLIC_KEY });
});

app.post('/push/subscribe', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const { subscription } = req.body;
    if (!subscription || !subscription.endpoint || !subscription.keys) return res.status(400).json({ error: 'Nevažeća pretplata' });
    await pool.query(
      `INSERT INTO push_subscriptions ("userId", endpoint, p256dh, auth) VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint) DO UPDATE SET "userId" = $1`,
      [decoded.userId, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth]
    );
    res.json({ message: 'Pretplata na notifikacije uspešna!' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/push/unsubscribe', async (req, res) => {
  try {
    const { endpoint } = req.body;
    if (endpoint) await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
    res.json({ message: 'Odjavljeno sa notifikacija' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/poruka', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const { ka_user_id, tekst } = req.body;
    if (!tekst || !ka_user_id) return res.status(400).json({ error: 'Nedostaju podaci' });
    if (decoded.userId === parseInt(ka_user_id)) return res.status(400).json({ error: 'Ne možete pisati sebi' });
    const result = await pool.query(`INSERT INTO poruke (od_user_id, ka_user_id, tekst) VALUES ($1, $2, $3) RETURNING id`, [decoded.userId, ka_user_id, tekst.trim()]);
    const primalac = await pool.query('SELECT ime, email FROM users WHERE id = $1', [ka_user_id]);
    const posiljalac = await pool.query('SELECT ime FROM users WHERE id = $1', [decoded.userId]);
    if (primalac.rows[0] && primalac.rows[0].email) {
      posaljiEmailNotifikaciju(primalac.rows[0].email, primalac.rows[0].ime, posiljalac.rows[0]?.ime || 'Korisnik').catch(e => console.error('Email async greška:', e.message));
    }
    posaljiPushNotifikaciju(
      ka_user_id,
      `📬 Nova poruka od ${posiljalac.rows[0]?.ime || 'korisnika'}`,
      tekst.trim().substring(0, 100),
      '/moj-profil.html'
    ).catch(e => console.error('Push async greška:', e.message));
    res.json({ message: 'Poruka poslata!', id: result.rows[0].id });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/inbox', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(`SELECT p.*, u.ime as "odIme", u.slika as "odSlika" FROM poruke p JOIN users u ON p.od_user_id = u.id WHERE p.ka_user_id = $1 ORDER BY p.created_at DESC`, [decoded.userId]);
    res.json(result.rows);
  } catch (err) { res.status(401).json({ error: 'Nevažeći token' }); }
});

app.get('/inbox/broj', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(`SELECT COUNT(*) FROM poruke WHERE ka_user_id = $1 AND procitano = FALSE`, [decoded.userId]);
    res.json({ broj: parseInt(result.rows[0].count) });
  } catch (err) { res.status(401).json({ error: 'Nevažeći token' }); }
});

app.get('/konverzacija/:drugUserId', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const mojId = decoded.userId;
    const drugId = parseInt(req.params.drugUserId);
    const result = await pool.query(
      `SELECT p.*, u_od.ime as "odIme", u_od.slika as "odSlika", u_ka.ime as "kaIme" FROM poruke p JOIN users u_od ON p.od_user_id = u_od.id JOIN users u_ka ON p.ka_user_id = u_ka.id WHERE (p.od_user_id = $1 AND p.ka_user_id = $2) OR (p.od_user_id = $2 AND p.ka_user_id = $1) ORDER BY p.created_at ASC`,
      [mojId, drugId]
    );
    await pool.query(`UPDATE poruke SET procitano = TRUE WHERE ka_user_id = $1 AND od_user_id = $2 AND procitano = FALSE`, [mojId, drugId]);
    const drug = await pool.query(`SELECT id, ime, slika FROM users WHERE id = $1`, [drugId]);
    res.json({ poruke: result.rows, drug: drug.rows[0] || null });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/konverzacije', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const mojId = decoded.userId;
    const result = await pool.query(
      `SELECT DISTINCT ON (drug_id) drug_id, drug_ime, drug_slika, poslednja_poruka, poslednje_vreme, neprocitane FROM (SELECT CASE WHEN p.od_user_id = $1 THEN p.ka_user_id ELSE p.od_user_id END as drug_id, CASE WHEN p.od_user_id = $1 THEN u_ka.ime ELSE u_od.ime END as drug_ime, CASE WHEN p.od_user_id = $1 THEN u_ka.slika ELSE u_od.slika END as drug_slika, p.tekst as poslednja_poruka, p.created_at as poslednje_vreme, (SELECT COUNT(*) FROM poruke p2 WHERE p2.od_user_id = CASE WHEN p.od_user_id = $1 THEN p.ka_user_id ELSE p.od_user_id END AND p2.ka_user_id = $1 AND p2.procitano = FALSE) as neprocitane FROM poruke p JOIN users u_od ON p.od_user_id = u_od.id JOIN users u_ka ON p.ka_user_id = u_ka.id WHERE p.od_user_id = $1 OR p.ka_user_id = $1 ORDER BY p.created_at DESC) sub ORDER BY drug_id, poslednje_vreme DESC`,
      [mojId]
    );
    const sortirano = result.rows.sort((a, b) => new Date(b.poslednje_vreme) - new Date(a.poslednje_vreme));
    res.json(sortirano);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/poruka/:id/procitano', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    await pool.query(`UPDATE poruke SET procitano = TRUE WHERE id = $1 AND ka_user_id = $2`, [req.params.id, decoded.userId]);
    res.json({ message: 'Označeno kao pročitano' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/poruka/:id', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    await pool.query(`DELETE FROM poruke WHERE id = $1 AND (ka_user_id = $2 OR od_user_id = $2)`, [req.params.id, decoded.userId]);
    res.json({ message: 'Poruka obrisana' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/ocena', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const { za_user_id, ocena, komentar } = req.body;
    if (!za_user_id || !ocena) return res.status(400).json({ error: 'Nedostaju podaci' });
    if (ocena < 1 || ocena > 5) return res.status(400).json({ error: 'Ocena mora biti između 1 i 5' });
    if (decoded.userId === parseInt(za_user_id)) return res.status(400).json({ error: 'Ne možete oceniti sebe' });
    const userCheck = await pool.query('SELECT created_at FROM users WHERE id = $1', [decoded.userId]);
    if (!userCheck.rows[0]) return res.status(404).json({ error: 'Korisnik nije pronađen' });
    const razlikaDana = (new Date() - new Date(userCheck.rows[0].created_at)) / (1000 * 60 * 60 * 24);
    if (razlikaDana < 7) return res.status(403).json({ error: 'Vaš nalog mora biti star najmanje 7 dana da biste mogli da ocenjujete.' });
    const porukaCheck = await pool.query('SELECT id FROM poruke WHERE od_user_id = $1 AND ka_user_id = $2 LIMIT 1', [decoded.userId, za_user_id]);
    if (porukaCheck.rows.length === 0) return res.status(403).json({ error: 'Možete oceniti samo prodavce sa kojima ste stupili u kontakt putem poruke.' });
    await pool.query(`INSERT INTO ocene (od_user_id, za_user_id, ocena, komentar) VALUES ($1, $2, $3, $4) ON CONFLICT (od_user_id, za_user_id) DO UPDATE SET ocena = $3, komentar = $4, created_at = CURRENT_TIMESTAMP`, [decoded.userId, za_user_id, ocena, komentar || null]);
    res.json({ message: 'Ocena uspešno dodata!' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/ocene/:userId', async (req, res) => {
  try {
    const result = await pool.query(`SELECT o.*, u.ime as "odIme", u.slika as "odSlika" FROM ocene o JOIN users u ON o.od_user_id = u.id WHERE o.za_user_id = $1 ORDER BY o.created_at DESC`, [req.params.userId]);
    const prosek = result.rows.length > 0 ? (result.rows.reduce((sum, r) => sum + r.ocena, 0) / result.rows.length).toFixed(1) : null;
    res.json({ ocene: result.rows, prosek, ukupno: result.rows.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/moja-ocena/:za_user_id', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(`SELECT * FROM ocene WHERE od_user_id = $1 AND za_user_id = $2`, [decoded.userId, req.params.za_user_id]);
    res.json(result.rows[0] || null);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/lista-zelja', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const { proizvod_id } = req.body;
    if (!proizvod_id) return res.status(400).json({ error: 'Nedostaje proizvod_id' });
    await pool.query(`INSERT INTO lista_zelja (user_id, proizvod_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [decoded.userId, proizvod_id]);
    res.json({ message: 'Dodato u listu želja!' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/lista-zelja/:proizvod_id', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    await pool.query(`DELETE FROM lista_zelja WHERE user_id = $1 AND proizvod_id = $2`, [decoded.userId, req.params.proizvod_id]);
    res.json({ message: 'Uklonjeno iz liste želja' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/lista-zelja', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(`SELECT p.*, u.ime as "prodavacIme", lz.created_at as "dodato" FROM lista_zelja lz JOIN proizvodi p ON lz.proizvod_id = p.id JOIN users u ON p."userId" = u.id WHERE lz.user_id = $1 ORDER BY lz.created_at DESC`, [decoded.userId]);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/lista-zelja/provjeri/:proizvod_id', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.json({ uListi: false });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(`SELECT id FROM lista_zelja WHERE user_id = $1 AND proizvod_id = $2`, [decoded.userId, req.params.proizvod_id]);
    res.json({ uListi: result.rows.length > 0 });
  } catch (err) { res.json({ uListi: false }); }
});

// ===== BLOG RUTE =====
app.post('/blog', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const { naslov, tekst, slikaBase64, videoUrl } = req.body;
    if (!naslov || !naslov.trim()) return res.status(400).json({ error: 'Naslov je obavezan' });
    if (!tekst || !tekst.trim()) return res.status(400).json({ error: 'Tekst bloga je obavezan' });
    const slikaUrl = await uploadSlika(slikaBase64);

    // Generiši jedinstven slug od naslova (npr. "kako-pravim-pravi-domaci-ajvar"),
    // a ako već postoji isti slug, doda se -2, -3... da ostane jedinstven.
    const osnovaSluga = napraviSlug(naslov.trim());
    const postojeci = await pool.query(`SELECT slug FROM blogovi WHERE slug = $1 OR slug LIKE $2`, [osnovaSluga, `${osnovaSluga}-%`]);
    const zauzetiSlugovi = new Set(postojeci.rows.map(r => r.slug));
    let slug = osnovaSluga, brojac = 2;
    while (zauzetiSlugovi.has(slug)) { slug = `${osnovaSluga}-${brojac++}`; }

    const result = await pool.query(`INSERT INTO blogovi ("userId", naslov, tekst, slika, video, slug) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [decoded.userId, naslov.trim(), tekst.trim(), slikaUrl || null, videoUrl || null, slug]);
    res.json({ message: 'Blog uspešno objavljen!', blogId: result.rows[0].id, slug });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška na serveru' });
  }
});

app.get('/blogovi', async (req, res) => {
  try {
    const { userId, limit, offset } = req.query;
    let sql = `SELECT b.*, u.ime as "autorIme", u.slika as "autorSlika", u.lokacija as "autorLokacija" FROM blogovi b JOIN users u ON b."userId" = u.id WHERE 1=1`;
    const params = []; let i = 1;
    if (userId) { sql += ` AND b."userId" = $${i++}`; params.push(userId); }
    sql += ` ORDER BY b.created_at DESC`;
    if (limit) { sql += ` LIMIT $${i++}`; params.push(parseInt(limit)); }
    if (offset) { sql += ` OFFSET $${i++}`; params.push(parseInt(offset)); }
    const result = await pool.query(sql, params);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Greška pri učitavanju blogova' });
  }
});

app.get('/blog/:id', async (req, res) => {
  try {
    const result = await pool.query(`SELECT b.*, u.ime as "autorIme", u.slika as "autorSlika", u.lokacija as "autorLokacija", u.username as "autorUsername", u.id as "autorId" FROM blogovi b JOIN users u ON b."userId" = u.id WHERE b.id = $1`, [req.params.id]);
    if (!result.rows[0]) return res.status(404).json({ error: 'Blog nije pronađen' });
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: 'Greška na serveru' }); }
});

app.delete('/blog/:id', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const check = await pool.query('SELECT "userId" FROM blogovi WHERE id = $1', [req.params.id]);
    if (!check.rows[0]) return res.status(404).json({ error: 'Blog nije pronađen' });
    if (check.rows[0].userId !== decoded.userId) return res.status(403).json({ error: 'Nemate dozvolu' });
    await pool.query('DELETE FROM blogovi WHERE id = $1', [req.params.id]);
    res.json({ message: 'Blog uspešno obrisan' });
  } catch (err) { res.status(500).json({ error: 'Greška pri brisanju' }); }
});

// ============================================================================
// ===== STATISTIKA POSETA (profil / proizvod / kontakt) + ČESTITKE PRODAVCIMA =====
// Ne menja nijednu postojeću rutu. Stara ruta /prijavi-klik-telefon i dalje radi.
// ============================================================================

const cryptoStat = require('crypto');

// Tabela događaja (pravi se sama pri startu servera ako ne postoji)
(async () => {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS dogadjaji (
      id SERIAL PRIMARY KEY,
      tip TEXT NOT NULL,
      prodavac_id INTEGER NOT NULL,
      proizvod_id INTEGER,
      izvor TEXT,
      visitor_id TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS dogadjaji_prodavac_vreme_idx ON dogadjaji (prodavac_id, created_at)`);
    console.log('Tabela dogadjaji spremna.');
  } catch (err) {
    console.error('Greška pri pravljenju tabele dogadjaji:', err.message);
  }
})();

const DOZVOLJENI_DOGADJAJI = ['profil', 'proizvod', 'telefon', 'viber', 'whatsapp', 'poruka'];
const KONTAKT_DOGADJAJI = ['telefon', 'viber', 'whatsapp', 'poruka'];
const BOT_REGEX = /bot|crawl|spider|slurp|facebookexternalhit|preview|headless|lighthouse|pingdom|uptime|monitor|curl|wget|python-requests|axios|node-fetch|go-http-client/i;

// Odakle je posetilac došao (na osnovu document.referrer koji šalje frontend)
function izvorPosete(ref) {
  if (!ref || typeof ref !== 'string') return 'direktno';
  let host = '';
  try { host = new URL(ref).hostname.toLowerCase(); } catch (e) { return 'ostalo'; }
  if (host.endsWith('lokalniplodovi.rs')) return 'sajt';
  if (host.endsWith('railway.app')) return 'podela';           // link iz "Podeli" dugmeta (FB/IG share stranica)
  if (/(^|\.)google\./.test(host)) return 'google';
  if (/(^|\.)(facebook\.com|fb\.com|fb\.me|fb\.watch|m\.me)$/.test(host)) return 'facebook';
  if (/(^|\.)instagram\.com$/.test(host)) return 'instagram';
  if (/(^|\.)(bing\.com|duckduckgo\.com|yahoo\.com|yandex\.com)$/.test(host)) return 'pretrazivac';
  if (/(^|\.)(viber\.com|wa\.me|whatsapp\.com)$/.test(host)) return 'poruke';
  return 'ostalo';
}

function escapeHtmlStat(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Beleži događaj. Ne broji: prodavca koji gleda sopstveni profil, admina, botove,
// i isti uređaj koji ponovi isti događaj u roku od 30 minuta.
app.post('/dogadjaj', async (req, res) => {
  try {
    const { tip, prodavac_id, proizvod_id, referrer, visitor_id } = req.body || {};
    const prodavacId = parseInt(prodavac_id);
    let proizvodId = proizvod_id ? parseInt(proizvod_id) : null;
    if (Number.isNaN(proizvodId)) proizvodId = null;
    if (!DOZVOLJENI_DOGADJAJI.includes(tip) || !prodavacId) {
      return res.status(400).json({ error: 'Neispravni podaci' });
    }

    const ua = req.headers['user-agent'] || '';
    if (BOT_REGEX.test(ua)) return res.json({ ok: true, brojano: false, razlog: 'bot' });

    // Admin (šalje x-admin-password) se ne broji
    const adminLozinka = req.headers['x-admin-password'];
    if (adminLozinka && adminLozinka === process.env.ADMIN_PASSWORD) {
      return res.json({ ok: true, brojano: false, razlog: 'admin' });
    }

    // Prodavac koji je prijavljen i gleda SVOJ profil/proizvode se ne broji
    const token = req.headers.authorization?.split(' ')[1];
    if (token) {
      try {
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.userId === prodavacId) return res.json({ ok: true, brojano: false, razlog: 'vlasnik' });
      } catch (e) { /* nevažeći token = tretira se kao običan posetilac */ }
    }

    const vid = (typeof visitor_id === 'string' && visitor_id.length >= 8 && visitor_id.length <= 64)
      ? visitor_id
      : cryptoStat.createHash('sha256').update(String(req.headers['x-forwarded-for'] || req.ip || '') + ua).digest('hex').slice(0, 32);

    const izvor = izvorPosete(referrer);

    const result = await pool.query(
      `INSERT INTO dogadjaji (tip, prodavac_id, proizvod_id, izvor, visitor_id)
       SELECT $1::text, $2::int, $3::int, $4::text, $5::text
       WHERE EXISTS (SELECT 1 FROM users WHERE id = $2::int)
         AND NOT EXISTS (
           SELECT 1 FROM dogadjaji
           WHERE visitor_id = $5::text AND tip = $1::text AND prodavac_id = $2::int
             AND COALESCE(proizvod_id, 0) = COALESCE($3::int, 0)
             AND created_at > NOW() - INTERVAL '30 minutes'
         )`,
      [tip, prodavacId, proizvodId, izvor, vid]
    );
    res.json({ ok: true, brojano: result.rowCount > 0 });
  } catch (err) {
    console.error('Događaj greška:', err.message);
    res.status(500).json({ error: 'Greška na serveru' });
  }
});

// Admin: pregled poseta po prodavcima, po danima i po izvorima (za zadnjih ?dana=7)
app.get('/admin/statistika-poseta', adminAuth, async (req, res) => {
  try {
    let dana = parseInt(req.query.dana);
    if (!dana || dana < 1) dana = 7;
    if (dana > 365) dana = 365;

    const prodavci = await pool.query(
      `SELECT u.id, u.ime, u.lokacija, u.aktivan,
              COUNT(d.id) FILTER (WHERE d.tip = 'profil') AS profil,
              COUNT(DISTINCT d.visitor_id) FILTER (WHERE d.tip = 'profil') AS posetilaca,
              COUNT(d.id) FILTER (WHERE d.tip = 'proizvod') AS proizvod,
              COUNT(d.id) FILTER (WHERE d.tip = ANY($2::text[])) AS kontakt,
              COUNT(d.id) FILTER (WHERE d.tip = 'telefon') AS telefon
       FROM users u
       LEFT JOIN dogadjaji d ON d.prodavac_id = u.id AND d.created_at > NOW() - make_interval(days => $1::int)
       WHERE (u.tip = 'prodavac' OR u.tip IS NULL)
       GROUP BY u.id, u.ime, u.lokacija, u.aktivan
       ORDER BY profil DESC, kontakt DESC, u.ime ASC`,
      [dana, KONTAKT_DOGADJAJI]
    );

    const poDanima = await pool.query(
      `SELECT d.created_at::date AS dan,
              COUNT(*) FILTER (WHERE d.tip = 'profil') AS profil,
              COUNT(*) FILTER (WHERE d.tip = 'proizvod') AS proizvod,
              COUNT(*) FILTER (WHERE d.tip = ANY($2::text[])) AS kontakt
       FROM dogadjaji d
       WHERE d.created_at > NOW() - make_interval(days => $1::int)
       GROUP BY dan ORDER BY dan ASC`,
      [dana, KONTAKT_DOGADJAJI]
    );

    const izvori = await pool.query(
      `SELECT COALESCE(izvor, 'direktno') AS izvor, COUNT(*) AS broj
       FROM dogadjaji
       WHERE tip = 'profil' AND created_at > NOW() - make_interval(days => $1::int)
       GROUP BY izvor ORDER BY broj DESC`,
      [dana]
    );

    const ukupno = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE tip = 'profil') AS profil,
              COUNT(*) FILTER (WHERE tip = 'proizvod') AS proizvod,
              COUNT(*) FILTER (WHERE tip = ANY($2::text[])) AS kontakt,
              COUNT(DISTINCT visitor_id) AS posetilaca
       FROM dogadjaji WHERE created_at > NOW() - make_interval(days => $1::int)`,
      [dana, KONTAKT_DOGADJAJI]
    );

    res.json({ dana, ukupno: ukupno.rows[0], prodavci: prodavci.rows, poDanima: poDanima.rows, izvori: izvori.rows });
  } catch (err) {
    console.error('Statistika poseta greška:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Admin: šalje čestitku prodavcu. Push ako ima uključena obaveštenja, inače email.
app.post('/admin/posalji-cestitku', adminAuth, async (req, res) => {
  try {
    const { userId, poruka, naslov } = req.body || {};
    const tekst = (poruka || '').toString().trim();
    if (!userId || !tekst) return res.status(400).json({ error: 'Nedostaje prodavac ili poruka' });

    const u = await pool.query('SELECT id, ime, email FROM users WHERE id = $1', [userId]);
    const prodavac = u.rows[0];
    if (!prodavac) return res.status(404).json({ error: 'Prodavac nije pronađen' });

    const naslovFinal = (naslov || '').toString().trim() || '🎉 Čestitamo!';
    const subs = await pool.query('SELECT COUNT(*) FROM push_subscriptions WHERE "userId" = $1', [userId]);

    if (parseInt(subs.rows[0].count) > 0) {
      await posaljiPushNotifikaciju(userId, naslovFinal, tekst.substring(0, 200), '/moj-profil.html');
      return res.json({ message: `Push obaveštenje poslato prodavcu ${prodavac.ime}`, kanal: 'push' });
    }

    if (prodavac.email) {
      await brevoPosaljiMejl(
        prodavac.email,
        naslovFinal,
        `<div style="font-family:Arial,sans-serif;max-width:500px;margin:0 auto;padding:20px;">
          <h2 style="color:#2e7d32;">🌿 LokalniPlodovi</h2>
          <p>Pozdrav <strong>${escapeHtmlStat(prodavac.ime || '')}</strong>,</p>
          <div style="background:#f5f5f5;padding:15px;border-radius:8px;">${escapeHtmlStat(tekst).replace(/\n/g, '<br>')}</div>
          <a href="https://lokalniplodovi.rs/moj-profil.html" style="display:inline-block;background:#2e7d32;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;margin-top:10px;">Otvori profil</a>
          <p style="color:#999;font-size:12px;margin-top:30px;">LokalniPlodovi • lokalniplodovi.rs</p>
        </div>`
      );
      return res.json({ message: `Prodavac ${prodavac.ime} nema uključena obaveštenja — poslato mejlom`, kanal: 'email' });
    }

    res.status(400).json({ error: 'Prodavac nema ni push obaveštenja ni email' });
  } catch (err) {
    console.error('Čestitka greška:', err.message);
    res.status(500).json({ error: err.message });
  }
});
// ===== KRAJ: STATISTIKA POSETA + ČESTITKE =====

// ============================================================================
// ===== ADMIN: PORUKE IZ SLUŽBENOG NALOGA (kupcima, prodavcima, izabranima) =====
// Službeni nalog = korisnik #1 (može se promeniti promenljivom PLATFORMA_ID na Railway-u).
// ============================================================================
const PLATFORMA_ID = parseInt(process.env.PLATFORMA_ID) || 1;
let platformaNalogKes = null;

async function platformaNalog() {
  if (platformaNalogKes) return platformaNalogKes;
  const r = await pool.query('SELECT id, ime FROM users WHERE id = $1 LIMIT 1', [PLATFORMA_ID]);
  if (r.rows[0]) platformaNalogKes = r.rows[0];
  return platformaNalogKes;
}

app.get('/admin/platforma-nalog', adminAuth, async (req, res) => {
  try {
    const n = await platformaNalog();
    if (!n) return res.status(404).json({ error: 'Službeni nalog #' + PLATFORMA_ID + ' nije pronađen' });
    res.json({ id: n.id, ime: n.ime });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/admin/poruka-korisnicima', adminAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const tekst = (b.tekst || '').toString().trim();
    const grupa = (b.grupa || '').toString();
    const mesto = (b.mesto || '').toString().trim();
    const saljiMejl = b.saljiMejl !== false;
    if (!tekst) return res.status(400).json({ error: 'Poruka ne može biti prazna' });
    if (tekst.length > 1000) return res.status(400).json({ error: 'Poruka je predugačka (najviše 1000 karaktera)' });
    if (!['kupci', 'prodavci', 'ids'].includes(grupa)) return res.status(400).json({ error: 'Nepoznata grupa' });

    const nalog = await platformaNalog();
    if (!nalog) return res.status(404).json({ error: 'Službeni nalog #' + PLATFORMA_ID + ' nije pronađen' });

    let sql = `SELECT id, ime, email, tip FROM users WHERE id <> $1`;
    const params = [nalog.id]; let i = 2;
    if (grupa === 'kupci') sql += ` AND tip = 'kupac'`;
    else if (grupa === 'prodavci') sql += ` AND (tip = 'prodavac' OR tip IS NULL)`;
    else {
      const ids = (Array.isArray(b.ids) ? b.ids : []).map(x => parseInt(x)).filter(x => Number.isInteger(x));
      if (!ids.length) return res.status(400).json({ error: 'Unesite bar jedan ID korisnika' });
      sql += ` AND id = ANY($${i++}::int[])`; params.push(ids);
    }
    if (mesto && grupa !== 'ids') { sql += ` AND lokacija ILIKE $${i++}`; params.push(`%${mesto}%`); }
    sql += ` ORDER BY id ASC LIMIT 500`;
    const primaoci = (await pool.query(sql, params)).rows;
    if (!primaoci.length) return res.status(400).json({ error: 'Nema korisnika za ovu grupu' });
    if (saljiMejl && primaoci.length > 250) {
      return res.status(400).json({ error: 'Za više od 250 primalaca isključite email obaveštenje (dnevno ograničenje Brevo-a).' });
    }

    // Odmah odgovori; slanje ide u pozadini, malo po malo
    res.json({ message: `Slanje pokrenuto: ${primaoci.length} primalaca. Rezultat u Railway Deploy Logs.`, broj: primaoci.length });

    (async () => {
      let ok = 0, greske = 0;
      for (const p of primaoci) {
        try {
          await pool.query(`INSERT INTO poruke (od_user_id, ka_user_id, tekst) VALUES ($1, $2, $3)`, [nalog.id, p.id, tekst]);
          const stranica = p.tip === 'kupac' ? '/kupac-profil.html' : '/moj-profil.html';
          await posaljiPushNotifikaciju(p.id, `📬 Nova poruka od ${nalog.ime || 'Lokalni Plodovi'}`, tekst.substring(0, 100), stranica);
          if (saljiMejl && p.email) {
            await brevoPosaljiMejl(
              p.email,
              '📬 Imate novu poruku na LokalniPlodovi',
              `<div style="font-family:Arial,sans-serif;max-width:500px;margin:0 auto;padding:20px;">
                <h2 style="color:#2e7d32;">🌿 LokalniPlodovi</h2>
                <p>Pozdrav <strong>${escapeHtmlStat(p.ime || '')}</strong>,</p>
                <p>Dobili ste novu poruku od <strong>${escapeHtmlStat(nalog.ime || 'Lokalni Plodovi')}</strong>:</p>
                <div style="background:#f5f5f5;padding:15px;border-radius:8px;">${escapeHtmlStat(tekst).replace(/\n/g, '<br>')}</div>
                <a href="https://lokalniplodovi.rs${stranica}" style="display:inline-block;background:#2e7d32;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;margin-top:10px;">Otvori poruke</a>
                <p style="color:#999;font-size:12px;margin-top:30px;">LokalniPlodovi • lokalniplodovi.rs</p>
              </div>`
            );
          }
          ok++;
        } catch (e) { greske++; console.error('Poruka korisniku #' + p.id + ' greška:', e.message); }
        await new Promise(r => setTimeout(r, 300));
      }
      console.log(`📨 Poruke iz službenog naloga završene: uspešno ${ok}, neuspešno ${greske}`);
    })();
  } catch (err) {
    console.error('Poruka korisnicima greška:', err.message);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});
// ===== KRAJ: PORUKE IZ SLUŽBENOG NALOGA =====

// ===== REKLAMNE PARCELE (kvadrati na početnoj; upravlja se iz admin panela) =====
const REKLAME_PARCELA = 7;   // 1-4: kvadrati na početnoj, 5-7: vrh početne stranice (umesto fotografija)
const REKLAME_KVADRATA = 4;

(async () => {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS reklame (
      parcela INTEGER PRIMARY KEY,
      oglasivac TEXT NOT NULL,
      slika TEXT NOT NULL,
      link TEXT NOT NULL,
      vazi_do DATE,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await pool.query(`ALTER TABLE reklame ADD COLUMN IF NOT EXISTS opis TEXT`);
    await pool.query(`CREATE TABLE IF NOT EXISTS reklame_klikovi (
      id SERIAL PRIMARY KEY,
      parcela INTEGER NOT NULL,
      oglasivac TEXT,
      visitor_id TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS reklame_klikovi_idx ON reklame_klikovi (parcela, created_at)`);
  } catch (err) { console.error('Greška pri pravljenju tabela za reklame:', err.message); }
})();

// Javno: popunjene parcele čiji rok nije istekao
app.get('/reklame', async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT parcela, oglasivac, slika, link, opis FROM reklame
       WHERE parcela BETWEEN 1 AND $1 AND (vazi_do IS NULL OR vazi_do >= CURRENT_DATE)
       ORDER BY parcela ASC`, [REKLAME_PARCELA]);
    res.setHeader('Cache-Control', 'public, max-age=30');
    res.json({ ukupno: REKLAME_KVADRATA, reklame: r.rows });
  } catch (err) {
    console.error('Reklame greška:', err.message);
    res.status(500).json({ error: 'Greška na serveru' });
  }
});

// Javno: brojač klikova (ne broje se botovi; isti uređaj ne duplira klik u 10 s)
app.post('/reklama-klik', async (req, res) => {
  try {
    const { parcela, visitor_id } = req.body || {};
    const p = parseInt(parcela);
    if (!(p >= 1 && p <= REKLAME_PARCELA)) return res.status(400).json({ error: 'Nepoznata parcela' });
    if (BOT_REGEX.test(req.headers['user-agent'] || '')) return res.json({ ok: true, brojano: false });
    const vid = (typeof visitor_id === 'string' && visitor_id.length >= 8 && visitor_id.length <= 64) ? visitor_id : null;
    const r = await pool.query(
      `INSERT INTO reklame_klikovi (parcela, oglasivac, visitor_id)
       SELECT k.parcela, k.oglasivac, $2::text FROM reklame k
       WHERE k.parcela = $1::int AND (k.vazi_do IS NULL OR k.vazi_do >= CURRENT_DATE)
         AND NOT EXISTS (SELECT 1 FROM reklame_klikovi x WHERE x.parcela = $1::int AND x.visitor_id = $2::text AND x.created_at > NOW() - INTERVAL '10 seconds')`,
      [p, vid]
    );
    res.json({ ok: true, brojano: r.rowCount > 0 });
  } catch (err) { res.status(500).json({ error: 'Greška na serveru' }); }
});

// Admin: sve parcele (i prazne) sa brojem klikova
app.get('/admin/reklame', adminAuth, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT parcela, oglasivac, slika, link, opis, to_char(vazi_do, 'YYYY-MM-DD') AS "vaziDo",
              (vazi_do IS NOT NULL AND vazi_do < CURRENT_DATE) AS istekla
       FROM reklame`);
    const k = await pool.query(
      `SELECT parcela, oglasivac, COUNT(*)::int AS ukupno,
              COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')::int AS zadnjih30
       FROM reklame_klikovi GROUP BY parcela, oglasivac`);
    const parcele = [];
    for (let i = 1; i <= REKLAME_PARCELA; i++) {
      const red = r.rows.find(x => x.parcela === i);
      if (!red) { parcele.push({ parcela: i, oglasivac: null }); continue; }
      const kl = k.rows.find(x => x.parcela === i && x.oglasivac === red.oglasivac);
      parcele.push({ ...red, klikova30: kl ? kl.zadnjih30 : 0, klikovaUkupno: kl ? kl.ukupno : 0 });
    }
    res.json({ parcele });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Admin: popuni ili izmeni parcelu
app.put('/admin/reklama/:parcela', adminAuth, async (req, res) => {
  try {
    const parcela = parseInt(req.params.parcela);
    if (!(parcela >= 1 && parcela <= REKLAME_PARCELA)) return res.status(400).json({ error: 'Nepoznata parcela' });
    const b = req.body || {};
    const oglasivac = (b.oglasivac || '').toString().trim();
    const link = (b.link || '').toString().trim();
    const vaziDo = (b.vaziDo || '').toString().trim();
    const opis = (b.opis || '').toString().trim();
    if (opis.length > 400) return res.status(400).json({ error: 'Opis može imati najviše 400 karaktera' });
    if (oglasivac.length < 2 || oglasivac.length > 80) return res.status(400).json({ error: 'Ime oglašivača mora imati 2-80 karaktera' });
    if (!/^https:\/\/[^\s"'<>]+$/i.test(link) || link.length > 500) return res.status(400).json({ error: 'Link mora početi sa https://' });
    if (vaziDo && !/^\d{4}-\d{2}-\d{2}$/.test(vaziDo)) return res.status(400).json({ error: 'Datum nije ispravan' });
    let slika = (b.slika || '').toString().trim();
    if (b.slikaBase64) {
      if (!/^data:image\/(jpeg|png|webp);base64,/.test(b.slikaBase64)) return res.status(400).json({ error: 'Slika mora biti JPG, PNG ili WebP' });
      slika = await uploadSlika(b.slikaBase64);
    }
    if (!slika.startsWith('https://res.cloudinary.com/')) return res.status(400).json({ error: 'Slika nije uspešno otpremljena, pokušajte ponovo' });
    await pool.query(
      `INSERT INTO reklame (parcela, oglasivac, slika, link, vazi_do, opis) VALUES ($1, $2, $3, $4, $5::date, $6)
       ON CONFLICT (parcela) DO UPDATE SET oglasivac = EXCLUDED.oglasivac, slika = EXCLUDED.slika,
         link = EXCLUDED.link, vazi_do = EXCLUDED.vazi_do, opis = EXCLUDED.opis, updated_at = NOW()`,
      [parcela, oglasivac, slika, link, vaziDo || null, opis || null]
    );
    res.json({ message: `Parcela ${parcela} je sačuvana` });
  } catch (err) {
    if (err.code === '22008' || err.code === '22007') return res.status(400).json({ error: 'Datum nije ispravan' });
    console.error('Reklama greška:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Admin: isprazni parcelu
app.delete('/admin/reklama/:parcela', adminAuth, async (req, res) => {
  try {
    await pool.query('DELETE FROM reklame WHERE parcela = $1', [parseInt(req.params.parcela) || 0]);
    res.json({ message: 'Parcela je ispražnjena' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// ===== KRAJ: REKLAMNE PARCELE =====
// ============================================================================
// ===== AI DIREKTOR: ZBIRNI IZVEŠTAJ (samo brojevi, bez ličnih podataka) =====
// Nalepi ovaj blok u server.js, odmah PRE linije:  const port = process.env.PORT || 3000;
// Zaštićeno tajnim ključem AI_KLJUC (Railway -> Variables). Samo čita, ništa ne menja.
// Koristi cryptoStat, PLATFORMA_ID, KONTAKT_DOGADJAJI i REKLAME_PARCELA koji su već definisani iznad.
// ============================================================================
function aiAuth(req, res, next) {
  const dobijen = Buffer.from(String(req.headers['x-ai-kljuc'] || ''));
  const tacan = Buffer.from(String(process.env.AI_KLJUC || ''));
  if (!tacan.length || dobijen.length !== tacan.length || !cryptoStat.timingSafeEqual(dobijen, tacan)) {
    return res.status(401).json({ error: 'Neovlašćen pristup' });
  }
  next();
}

app.get('/api/ai-izvestaj', aiAuth, async (req, res) => {
  try {
    let dana = parseInt(req.query.dana);
    if (!dana || dana < 1) dana = 7;
    if (dana > 90) dana = 90;
    const AKTIVAN = `(u.tip = 'prodavac' OR u.tip IS NULL) AND u.aktivan IS NOT FALSE`;
    const PERIOD = `NOW() - make_interval(days => $1::int)`;
    const red = async (sql, params) => (await pool.query(sql, params)).rows[0];

    const [korisnici, proizvodi, kompletnost, posete, izvori, bezPoseta, poruke, oglasi, reklame, reklameKlikovi, baneri] = await Promise.all([
      red(`SELECT
             COUNT(*) FILTER (WHERE ${AKTIVAN})::int AS prodavaca,
             COUNT(*) FILTER (WHERE u.tip = 'kupac')::int AS kupaca,
             COUNT(*) FILTER (WHERE u.tip = 'oglasivac')::int AS oglasivaca,
             COUNT(*) FILTER (WHERE ${AKTIVAN} AND u.created_at > ${PERIOD})::int AS novih_prodavaca,
             COUNT(*) FILTER (WHERE u.tip = 'kupac' AND u.created_at > ${PERIOD})::int AS novih_kupaca
           FROM users u`, [dana]),
      red(`SELECT COUNT(*)::int AS ukupno,
                  COUNT(*) FILTER (WHERE created_at > ${PERIOD})::int AS novih
           FROM proizvodi`, [dana]),
      red(`SELECT
             COUNT(*) FILTER (WHERE t.slika IS NULL OR t.slika = '')::int AS bez_profilne_slike,
             COUNT(*) FILTER (WHERE t.n_proizvoda = 0)::int AS bez_proizvoda,
             COUNT(*) FILTER (WHERE t.instagram IS NOT NULL OR t.facebook IS NOT NULL)::int AS sa_drustvenom_mrezom,
             COUNT(*) FILTER (WHERE COALESCE(t.mreze_odgovor, FALSE) = FALSE AND t.instagram IS NULL AND t.facebook IS NULL)::int AS nije_odgovorilo_o_mrezama,
             COUNT(*) FILTER (WHERE t.saglasnost_objave IS TRUE)::int AS dalo_saglasnost_za_objavu
           FROM (SELECT u.slika, u.instagram, u.facebook, u.mreze_odgovor, u.saglasnost_objave,
                        (SELECT COUNT(*) FROM proizvodi p WHERE p."userId" = u.id) AS n_proizvoda
                 FROM users u WHERE ${AKTIVAN}) t`),
      red(`SELECT
             COUNT(*) FILTER (WHERE tip = 'profil')::int AS pregleda_profila,
             COUNT(*) FILTER (WHERE tip = 'proizvod')::int AS pregleda_tezgi,
             COUNT(*) FILTER (WHERE tip = ANY($2::text[]))::int AS kontakata,
             COUNT(*) FILTER (WHERE tip = 'telefon')::int AS klikova_na_telefon,
             COUNT(DISTINCT visitor_id)::int AS jedinstvenih_posetilaca
           FROM dogadjaji WHERE created_at > ${PERIOD}`, [dana, KONTAKT_DOGADJAJI]),
      pool.query(`SELECT COALESCE(izvor, 'direktno') AS izvor, COUNT(*)::int AS broj
                  FROM dogadjaji WHERE tip = 'profil' AND created_at > ${PERIOD}
                  GROUP BY 1 ORDER BY broj DESC`, [dana]),
      red(`SELECT COUNT(*)::int AS broj FROM users u
           WHERE ${AKTIVAN} AND NOT EXISTS (
             SELECT 1 FROM dogadjaji d WHERE d.prodavac_id = u.id AND d.tip = 'profil' AND d.created_at > ${PERIOD})`, [dana]),
      red(`SELECT COUNT(*)::int AS broj FROM poruke WHERE od_user_id <> $2::int AND created_at > ${PERIOD}`, [dana, PLATFORMA_ID]),
      red(`SELECT
             COUNT(*) FILTER (WHERE aktivan = TRUE AND istice > NOW())::int AS aktivnih,
             COUNT(*) FILTER (WHERE created_at > ${PERIOD})::int AS novih,
             COUNT(*) FILTER (WHERE aktivan = TRUE AND istice > NOW() AND istaknut_do > NOW())::int AS istaknutih,
             COUNT(*) FILTER (WHERE aktivan = TRUE AND istice > NOW() AND prijave > 0)::int AS prijavljenih
           FROM oglasi`, [dana]),
      red(`SELECT
             COUNT(*) FILTER (WHERE vazi_do IS NULL OR vazi_do >= CURRENT_DATE)::int AS zauzeto,
             COUNT(*) FILTER (WHERE vazi_do >= CURRENT_DATE AND vazi_do <= CURRENT_DATE + 30)::int AS istice_u_30_dana
           FROM reklame WHERE parcela BETWEEN 1 AND $1::int`, [REKLAME_PARCELA]),
      red(`SELECT COUNT(*)::int AS broj FROM reklame_klikovi WHERE created_at > ${PERIOD}`, [dana]),
      red(`SELECT COUNT(*)::int AS broj FROM baner_klikovi WHERE created_at > ${PERIOD}`, [dana])
    ]);

    res.json({
      period_dana: dana,
      generisano: new Date().toISOString(),
      napomena: 'Pregled profila = otvorena stranica prodavca. Kontakt = klik na telefon, Viber, WhatsApp ili poruka. Kontakt nije potvrđena prodaja.',
      korisnici,
      proizvodi,
      kompletnost_profila_prodavaca: kompletnost,
      posete: { ...posete, prodavaca_bez_ijedne_posete: bezPoseta.broj,
                izvori_pregleda_profila: Object.fromEntries(izvori.rows.map(r => [r.izvor, r.broj])) },
      poruke_izmedju_korisnika: poruke.broj,
      oglasnik: oglasi,
      reklame: { ukupno_parcela: REKLAME_PARCELA, zauzeto: reklame.zauzeto, slobodno: REKLAME_PARCELA - reklame.zauzeto,
                 istice_u_30_dana: reklame.istice_u_30_dana, klikova_na_reklame: reklameKlikovi.broj },
      klikova_na_banere_oglasnika: baneri.broj
    });
  } catch (err) {
    console.error('AI izveštaj greška:', err.message);
    res.status(500).json({ error: 'Greška na serveru' });
  }
});
// ===== KRAJ: AI IZVEŠTAJ =====
// ===== TEMA POČETNE STRANE (praznični skinovi; bira se u admin panelu) =====
const TEME_DOZVOLJENE = ['auto', 'iskljuceno', 'nova-godina', 'dan-drzavnosti', 'osmi-mart', 'uskrs', 'prvi-maj'];
let temaKes = null, temaKesVreme = 0;

(async () => {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS podesavanja (
      kljuc TEXT PRIMARY KEY,
      vrednost TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);
  } catch (err) { console.error('Greška pri pravljenju tabele podesavanja:', err.message); }
})();

// Javno: koja je tema izabrana (ako baza ne odgovori, vraća 'auto', pa sajt bira po datumu)
app.get('/tema', async (req, res) => {
  try {
    if (!temaKes || Date.now() - temaKesVreme > 30000) {
      const r = await pool.query(`SELECT vrednost FROM podesavanja WHERE kljuc = 'tema'`);
      temaKes = (r.rows[0] && TEME_DOZVOLJENE.includes(r.rows[0].vrednost)) ? r.rows[0].vrednost : 'auto';
      temaKesVreme = Date.now();
    }
    res.setHeader('Cache-Control', 'public, max-age=30');
    res.json({ tema: temaKes });
  } catch (err) { res.json({ tema: 'auto' }); }
});

// Admin: promena teme
app.put('/admin/tema', adminAuth, async (req, res) => {
  try {
    const tema = ((req.body || {}).tema || '').toString();
    if (!TEME_DOZVOLJENE.includes(tema)) return res.status(400).json({ error: 'Nepoznata tema' });
    await pool.query(
      `INSERT INTO podesavanja (kljuc, vrednost) VALUES ('tema', $1)
       ON CONFLICT (kljuc) DO UPDATE SET vrednost = EXCLUDED.vrednost, updated_at = NOW()`, [tema]);
    temaKes = null;
    res.json({ message: 'Tema je sačuvana' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// ===== KRAJ: TEMA POČETNE STRANE =====
// ===== ZAHTEV ZA ISTICANJE OGLASA (oglašivač klikne "Pošalji zahtev"; admin dobija mejl i push) =====
(async () => {
  try { await pool.query(`ALTER TABLE oglasi ADD COLUMN IF NOT EXISTS istaknut_zahtev TIMESTAMPTZ`); }
  catch (err) { console.error('Greška pri dodavanju kolone istaknut_zahtev:', err.message); }
})();

app.post('/oglasi/:id/zahtev-isticanja', async (req, res) => {
  const k = oglasKorisnik(req);
  if (!k) return res.status(401).json({ error: 'Niste ulogovani' });
  try {
    const r = await pool.query(
      `SELECT o.id, o.naslov, o.telefon, o.istaknut_zahtev, u.ime, u.email
       FROM oglasi o JOIN users u ON u.id = o.user_id
       WHERE o.id = $1 AND o.user_id = $2 AND o.aktivan = TRUE AND o.istice > NOW()`,
      [parseInt(req.params.id) || 0, k.userId]);
    const o = r.rows[0];
    if (!o) return res.status(404).json({ error: 'Oglas nije pronađen' });
    // isti oglas se ne prijavljuje češće od jednom na sat
    if (o.istaknut_zahtev && Date.now() - new Date(o.istaknut_zahtev).getTime() < 60 * 60 * 1000) {
      return res.json({ message: 'Zahtev je već poslat. Javićemo vam se u najkraćem roku.' });
    }
    await pool.query(`UPDATE oglasi SET istaknut_zahtev = NOW() WHERE id = $1`, [o.id]);
    res.json({ message: 'Zahtev je poslat. Javićemo vam se u najkraćem roku.' });

    // obaveštenje ide u pozadini, posle odgovora korisniku
    brevoPosaljiMejl(
      'lokalniplodovi@gmail.com',
      `⭐ Zahtev za isticanje oglasa #${o.id}`,
      `<div style="font-family:Arial,sans-serif;max-width:500px;margin:0 auto;padding:20px;">
        <h2 style="color:#2e7d32;">⭐ Zahtev za isticanje oglasa</h2>
        <p><strong>${escapeHtmlStat(o.naslov)}</strong> (oglas #${o.id})</p>
        <p>Oglašivač: ${escapeHtmlStat(o.ime || '')}<br>Email: ${escapeHtmlStat(o.email || '')}<br>Telefon na oglasu: ${escapeHtmlStat(o.telefon || '')}</p>
        <p>Posle uplate: admin panel, tab Oglasnik, zvezdica kod tog oglasa.</p>
        <a href="https://lokalniplodovi.rs/oglasnik.html#oglas-${o.id}" style="display:inline-block;background:#2e7d32;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;margin-top:10px;">Otvori oglas</a>
      </div>`
    ).catch(e => console.error('Mejl za isticanje greška:', e.message));
    posaljiPushNotifikaciju(PLATFORMA_ID, '⭐ Zahtev za isticanje oglasa', String(o.naslov).substring(0, 80), '/admin').catch(() => {});
  } catch (err) {
    console.error('Zahtev za isticanje greška:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Greška na serveru' });
  }
});
// ===== KRAJ: ZAHTEV ZA ISTICANJE =====
const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`Server startovan na portu ${port}`);
});
