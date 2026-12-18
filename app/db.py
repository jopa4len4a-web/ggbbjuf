"""SQLite. Все обращения идут из одного asyncio-потока, поэтому блок tx() атомарен."""
import sqlite3
from contextlib import contextmanager
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, username TEXT, name TEXT,
  balance INTEGER NOT NULL DEFAULT 0 CHECK(balance >= 0),
  blocked INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS admins(
  username TEXT PRIMARY KEY, user_id INTEGER UNIQUE,
  is_owner INTEGER NOT NULL DEFAULT 0, added INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS dev_corner_access(
  user_id INTEGER PRIMARY KEY, username TEXT NOT NULL, granted_by INTEGER NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS deposits(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, provider TEXT NOT NULL, code TEXT NOT NULL,
  status TEXT NOT NULL, usd INTEGER, asset TEXT, asset_amount TEXT, note TEXT, reply TEXT,
  created INTEGER NOT NULL, updated INTEGER NOT NULL, UNIQUE(provider, code));
CREATE TABLE IF NOT EXISTS orders(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, usd INTEGER NOT NULL, rate INTEGER NOT NULL,
  total INTEGER NOT NULL, currency TEXT NOT NULL, phone TEXT NOT NULL, bank TEXT NOT NULL,
  fio TEXT NOT NULL, status TEXT NOT NULL, manager_id INTEGER, request_key TEXT NOT NULL,
  refunded INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL,
  UNIQUE(user_id, request_key));
CREATE TABLE IF NOT EXISTS payments(
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL,
  deadline INTEGER NOT NULL, expired_notified INTEGER NOT NULL DEFAULT 0, video_code TEXT,
  video_received INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, sender_id INTEGER NOT NULL,
  from_staff INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL,
  file_id TEXT);
CREATE TABLE IF NOT EXISTS ledger(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, delta INTEGER NOT NULL, reason TEXT NOT NULL,
  actor_id INTEGER, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS deal_msgs(
  chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, order_id INTEGER NOT NULL, tag TEXT NOT NULL,
  PRIMARY KEY(chat_id, message_id));
CREATE TABLE IF NOT EXISTS reply_map(
  chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, order_id INTEGER NOT NULL,
  PRIMARY KEY(chat_id, message_id));
CREATE TABLE IF NOT EXISTS referrals(
  user_id INTEGER PRIMARY KEY, referrer_id INTEGER NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ref_earnings(
  order_id INTEGER PRIMARY KEY, referrer_id INTEGER NOT NULL, amount INTEGER NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ref_bonus(
  id INTEGER PRIMARY KEY AUTOINCREMENT, referrer_id INTEGER NOT NULL, ends INTEGER NOT NULL,
  created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ref_bonus_referrer ON ref_bonus(referrer_id, ends);
CREATE TABLE IF NOT EXISTS broadcasts(
  id INTEGER PRIMARY KEY, actor_id INTEGER NOT NULL, text TEXT, from_chat INTEGER, message_id INTEGER,
  button INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, last_user INTEGER NOT NULL DEFAULT 0,
  max_user INTEGER NOT NULL, total INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS states(
  user_id INTEGER PRIMARY KEY, kind TEXT NOT NULL, order_id INTEGER NOT NULL,
  amount INTEGER, nonce TEXT, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS saved_reqs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, phone TEXT NOT NULL, bank TEXT NOT NULL,
  fio TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bad_requisites(
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, value TEXT NOT NULL,
  normalized TEXT NOT NULL UNIQUE, note TEXT NOT NULL DEFAULT '', added_by INTEGER NOT NULL, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS bad_requisites_normalized ON bad_requisites(normalized);
CREATE INDEX IF NOT EXISTS saved_reqs_user ON saved_reqs(user_id);
CREATE TABLE IF NOT EXISTS dev_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, actor INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
  usd INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sub_plans(
  id INTEGER PRIMARY KEY AUTOINCREMENT, days INTEGER NOT NULL, price INTEGER NOT NULL,
  bonus INTEGER NOT NULL, name TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS bonuses(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, bonus INTEGER NOT NULL, starts INTEGER NOT NULL,
  ends INTEGER NOT NULL, source TEXT NOT NULL, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS bonuses_user ON bonuses(user_id, ends);
CREATE TABLE IF NOT EXISTS promos(
  id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, value INTEGER NOT NULL,
  days INTEGER NOT NULL DEFAULT 0, max_uses INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0,
  expires INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS promo_uses(
  promo_id INTEGER NOT NULL, user_id INTEGER NOT NULL, created INTEGER NOT NULL,
  PRIMARY KEY(promo_id, user_id));

-- РОЗЫГРЫШИ --
CREATE TABLE IF NOT EXISTS giveaways(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  rules_text TEXT NOT NULL,
  start_date INTEGER NOT NULL,
  end_date INTEGER NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL DEFAULT 'classic',     -- classic | elimination (на выбывание)
  has_final INTEGER NOT NULL DEFAULT 0,     -- для elimination: есть ли отдельный гранд-финал
  created INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS giveaway_stages(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  giveaway_id INTEGER NOT NULL,
  stage_num INTEGER NOT NULL,
  places_count INTEGER NOT NULL,
  prizes TEXT NOT NULL, -- JSON массив: ["NFT", "100$", "Курс"]
  status TEXT NOT NULL DEFAULT 'pending',
  finished_at INTEGER DEFAULT 0,
  is_final INTEGER NOT NULL DEFAULT 0  -- гранд-финал: считается только среди уже прошедших этапы
);

CREATE TABLE IF NOT EXISTS giveaway_winners(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  giveaway_id INTEGER NOT NULL,
  stage INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  place INTEGER NOT NULL,
  turnover INTEGER NOT NULL,
  prize_text TEXT NOT NULL,
  is_paid INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL);
"""


class DB:
    def __init__(self, path):
        if str(path) != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.executescript(SCHEMA)
        # Обновление базы, созданной прошлой версией.
        if "file_id" not in [r["name"] for r in self.conn.execute("PRAGMA table_info(messages)")]:
            self.conn.execute("ALTER TABLE messages ADD COLUMN file_id TEXT")
        if "debt" not in [r["name"] for r in self.conn.execute("PRAGMA table_info(users)")]:
            self.conn.execute("ALTER TABLE users ADD COLUMN debt INTEGER NOT NULL DEFAULT 0")
        if "promo_bonus" not in [r["name"] for r in self.conn.execute("PRAGMA table_info(users)")]:
            self.conn.execute("ALTER TABLE users ADD COLUMN promo_bonus INTEGER NOT NULL DEFAULT 0")
        if "bonus" not in [r["name"] for r in self.conn.execute("PRAGMA table_info(orders)")]:
            self.conn.execute("ALTER TABLE orders ADD COLUMN bonus INTEGER NOT NULL DEFAULT 0")
        if "kind" not in [r["name"] for r in self.conn.execute("PRAGMA table_info(giveaways)")]:
            self.conn.execute("ALTER TABLE giveaways ADD COLUMN kind TEXT NOT NULL DEFAULT 'classic'")
        if "has_final" not in [r["name"] for r in self.conn.execute("PRAGMA table_info(giveaways)")]:
            self.conn.execute("ALTER TABLE giveaways ADD COLUMN has_final INTEGER NOT NULL DEFAULT 0")
        if "is_final" not in [r["name"] for r in self.conn.execute("PRAGMA table_info(giveaway_stages)")]:
            self.conn.execute("ALTER TABLE giveaway_stages ADD COLUMN is_final INTEGER NOT NULL DEFAULT 0")
        # Номер карты в заявках и сохранённых реквизитах (необязательное поле).
        for table in ("orders", "saved_reqs"):
            if "card" not in [r["name"] for r in self.conn.execute(f"PRAGMA table_info({table})")]:
                self.conn.execute(f"ALTER TABLE {table} ADD COLUMN card TEXT NOT NULL DEFAULT ''")

    @contextmanager
    def tx(self):
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            yield
        except BaseException:
            self.conn.execute("ROLLBACK")
            raise
        self.conn.execute("COMMIT")

    def run(self, sql, *args):
        return self.conn.execute(sql, args)

    def one(self, sql, *args):
        row = self.conn.execute(sql, args).fetchone()
        return dict(row) if row else None

    def all(self, sql, *args):
        return [dict(r) for r in self.conn.execute(sql, args).fetchall()]
