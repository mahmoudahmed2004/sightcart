"""Transactional sandbox orders. All prices and quantities are server-owned."""
import json
import sqlite3
from contextlib import contextmanager
from time import time
from uuid import uuid4

from fastapi import HTTPException


class Commerce:
    def __init__(self, path, products):
        self.path = path
        self.products = products
        with self.transaction() as db:
            db.execute("CREATE TABLE IF NOT EXISTS inventory (id INTEGER PRIMARY KEY, stock INTEGER CHECK(stock >= 0))")
            db.execute("CREATE TABLE IF NOT EXISTS carts (owner TEXT, product_id INTEGER, quantity INTEGER, PRIMARY KEY(owner, product_id))")
            db.execute("""CREATE TABLE IF NOT EXISTS orders (
                id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_id TEXT NOT NULL,
                status TEXT NOT NULL, total INTEGER NOT NULL, lines TEXT NOT NULL,
                expires REAL NOT NULL, UNIQUE(owner, request_id))""")
            db.executemany("INSERT OR IGNORE INTO inventory VALUES (?, ?)",
                           [(p.id, p.stock) for p in products.values()])

    @contextmanager
    def transaction(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            with db:
                db.execute("BEGIN IMMEDIATE")
                yield db
        finally:
            db.close()

    def release(self, db, row, status):
        for line in json.loads(row["lines"]):
            db.execute("UPDATE inventory SET stock=stock+? WHERE id=?",
                       (line["quantity"], line["product"]["id"]))
        db.execute("UPDATE orders SET status=? WHERE id=?", (status, row["id"]))

    def expire(self, db):
        for row in db.execute("SELECT * FROM orders WHERE status='pending' AND expires<=?", (time(),)).fetchall():
            self.release(db, row, "expired")

    def stock(self):
        with self.transaction() as db:
            self.expire(db)
            return dict(db.execute("SELECT id, stock FROM inventory").fetchall())

    def cart_data(self, db, owner):
        items = []
        for row in db.execute("""SELECT product_id, quantity, stock FROM carts
                JOIN inventory ON inventory.id=carts.product_id WHERE owner=? ORDER BY product_id""", (owner,)):
            product = self.products[row["product_id"]].model_copy(update={"stock": row["stock"]})
            items.append({"product": product.model_dump(), "quantity": row["quantity"]})
        return {"items": items, "subtotal_cents": sum(
            item["product"]["price_cents"] * item["quantity"] for item in items)}

    def cart(self, owner, change=None):
        with self.transaction() as db:
            self.expire(db)
            if change:
                product_id, quantity = change
                stock = db.execute("SELECT stock FROM inventory WHERE id=?", (product_id,)).fetchone()
                if stock is None:
                    raise HTTPException(404, "Product not found.")
                if quantity > stock["stock"]:
                    raise HTTPException(409, "That quantity is no longer available.")
                if quantity:
                    db.execute("INSERT OR REPLACE INTO carts VALUES (?,?,?)", (owner, product_id, quantity))
                else:
                    db.execute("DELETE FROM carts WHERE owner=? AND product_id=?", (owner, product_id))
            return self.cart_data(db, owner)

    @staticmethod
    def order(row):
        return {"id": row["id"], "status": row["status"], "total_cents": row["total"],
                "items": json.loads(row["lines"]), "expires_at": row["expires"]}

    def checkout(self, owner, request_id, expected_total):
        with self.transaction() as db:
            self.expire(db)
            row = db.execute("SELECT * FROM orders WHERE owner=? AND request_id=?", (owner, request_id)).fetchone()
            if row:
                if row["total"] != expected_total:
                    raise HTTPException(409, "Checkout key already used with another total.")
                return self.order(row)
            cart = self.cart_data(db, owner)
            if not cart["items"] or expected_total != cart["subtotal_cents"]:
                raise HTTPException(409, "Review your cart and current price before checkout.")
            for item in cart["items"]:
                result = db.execute("UPDATE inventory SET stock=stock-? WHERE id=? AND stock>=?",
                                    (item["quantity"], item["product"]["id"], item["quantity"]))
                if not result.rowcount:
                    raise HTTPException(409, "A cart item is no longer available.")
            order_id = uuid4().hex
            db.execute("INSERT INTO orders VALUES (?,?,?,?,?,?,?)",
                       (order_id, owner, request_id, "pending", expected_total,
                        json.dumps(cart["items"]), time() + 900))
            db.execute("DELETE FROM carts WHERE owner=?", (owner,))
            return self.order(db.execute("SELECT * FROM orders WHERE id=?", (order_id,)).fetchone())

    def orders(self, owner, order_id=None, action=None):
        with self.transaction() as db:
            self.expire(db)
            if order_id is None:
                return [self.order(row) for row in db.execute(
                    "SELECT * FROM orders WHERE owner=? ORDER BY expires DESC", (owner,))]
            row = db.execute("SELECT * FROM orders WHERE id=? AND owner=?", (order_id, owner)).fetchone()
            if row is None:
                raise HTTPException(404, "Order not found.")
            if action:
                source, target = {"pay": ("pending", "paid"), "cancel": ("pending", "cancelled"),
                                  "refund": ("paid", "refunded")}[action]
                if row["status"] == source:
                    if action == "pay":
                        db.execute("UPDATE orders SET status='paid' WHERE id=?", (order_id,))
                    else:
                        self.release(db, row, target)
                    row = db.execute("SELECT * FROM orders WHERE id=?", (order_id,)).fetchone()
                elif row["status"] != target:
                    raise HTTPException(409, f"Order is {row['status']}.")
            return self.order(row)
