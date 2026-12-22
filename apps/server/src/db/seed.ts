import { pool, withTx } from './pool';
import { hashPassword } from '../modules/auth/auth';

// Local demo data around Bengaluru. Names are fictional.
export const DEMO_PASSWORD = 'Tomato@123';

const RESTAURANTS = [
  { email: 'dosa@demo.tomato.live', name: 'Malleshwaram Dosa House', cuisine: 'South Indian', address: '8th Cross, Malleshwaram', lat: 13.0035, lng: 77.5709, prep: 10, rating: 4.6,
    menu: [['Masala Dosa', 'Crisp rice crepe, potato masala, chutneys', 'Dosa', 9000, true], ['Ghee Podi Idli', 'Mini idlis tossed in ghee and gunpowder', 'Idli', 8000, true], ['Rava Onion Dosa', 'Semolina dosa with onions and green chilli', 'Dosa', 11000, true], ['Filter Coffee', 'Strong decoction with hot milk', 'Drinks', 4000, true], ['Kesari Bath', 'Semolina, saffron, ghee', 'Sweets', 6000, true]] },
  { email: 'biryani@demo.tomato.live', name: 'Indiranagar Biryani Co.', cuisine: 'Biryani · Mughlai', address: '100 Feet Road, Indiranagar', lat: 12.9719, lng: 77.6412, prep: 18, rating: 4.4,
    menu: [['Chicken Dum Biryani', 'Slow-cooked basmati, raita, salan', 'Biryani', 32000, false], ['Mutton Biryani', 'Tender mutton, saffron rice', 'Biryani', 42000, false], ['Veg Dum Biryani', 'Seasonal vegetables, mint', 'Biryani', 24000, true], ['Chicken 65', 'Spicy fried chicken, curry leaves', 'Starters', 22000, false], ['Phirni', 'Rice pudding, pistachio', 'Desserts', 9000, true]] },
  { email: 'pizza@demo.tomato.live', name: 'Koramangala Woodfire', cuisine: 'Pizza · Italian', address: '5th Block, Koramangala', lat: 12.9352, lng: 77.6245, prep: 15, rating: 4.5,
    menu: [['Margherita', 'San Marzano tomato, fior di latte, basil', 'Pizza', 34000, true], ['Spicy Chicken Pizza', 'Chilli chicken, onion, jalapeño', 'Pizza', 42000, false], ['Truffle Mushroom', 'Wild mushroom, truffle oil', 'Pizza', 46000, true], ['Garlic Knots', 'With marinara', 'Sides', 15000, true], ['Tiramisu', 'Classic', 'Desserts', 22000, true]] },
  { email: 'thali@demo.tomato.live', name: 'Jayanagar Thali Kitchen', cuisine: 'North Indian · Thali', address: '4th Block, Jayanagar', lat: 12.9250, lng: 77.5938, prep: 14, rating: 4.3,
    menu: [['Rajasthani Thali', 'Dal baati, gatte, kadhi, rice, rotis', 'Thali', 28000, true], ['Paneer Butter Masala', 'With butter naan', 'Mains', 26000, true], ['Dal Makhani', 'Overnight black lentils', 'Mains', 21000, true], ['Jeera Rice', '', 'Rice', 12000, true], ['Gulab Jamun', 'Two pieces', 'Desserts', 7000, true]] },
  { email: 'noodle@demo.tomato.live', name: 'HSR Noodle Bar', cuisine: 'Asian · Noodles', address: '27th Main, HSR Layout', lat: 12.9116, lng: 77.6474, prep: 12, rating: 4.2,
    menu: [['Hakka Noodles', 'Wok-tossed, veggies', 'Noodles', 18000, true], ['Chilli Garlic Ramen', 'Spicy broth, soft egg', 'Ramen', 29000, false], ['Kung Pao Chicken', 'Peanuts, dried chillies', 'Mains', 27000, false], ['Veg Momos', 'Steamed, 8 pieces', 'Dim sum', 16000, true], ['Mango Sticky Rice', 'Seasonal', 'Desserts', 17000, true]] },
  { email: 'cafe@demo.tomato.live', name: 'Church Street Café', cuisine: 'Café · Breakfast', address: 'Church Street, CBD', lat: 12.9750, lng: 77.6050, prep: 8, rating: 4.4,
    menu: [['Avocado Toast', 'Sourdough, chilli flakes', 'Breakfast', 26000, true], ['Eggs Benedict', 'Hollandaise, ham', 'Breakfast', 32000, false], ['Cold Brew', '16 hour steep', 'Drinks', 18000, true], ['Banana Bread', 'Toasted, salted butter', 'Bakes', 14000, true], ['Shakshuka', 'Baked eggs, harissa', 'Breakfast', 28000, false]] },
] as const;

const RIDERS = [
  ['ravi@demo.tomato.live', 'Ravi Kumar', 12.9716, 77.5946],
  ['meena@demo.tomato.live', 'Meena S', 12.9781, 77.6408],
  ['arjun@demo.tomato.live', 'Arjun Rao', 12.9345, 77.6201],
  ['fatima@demo.tomato.live', 'Fatima Khan', 12.9279, 77.5890],
  ['kiran@demo.tomato.live', 'Kiran Gowda', 12.9150, 77.6440],
  ['deepa@demo.tomato.live', 'Deepa N', 13.0001, 77.5700],
] as const;

const CUSTOMERS = [
  ['asha@demo.tomato.live', 'Asha Menon', 'Flat 402, Brigade Gardens, Ulsoor', 12.9808, 77.6262],
  ['vikram@demo.tomato.live', 'Vikram Iyer', '12 MG Road, Ashok Nagar', 12.9755, 77.6060],
] as const;

export async function seed(log = console.log) {
  const exists = await pool.query(`select 1 from users where email='admin@demo.tomato.live'`);
  if (exists.rowCount) { log('seed: demo data already present'); return; }
  const pw = await hashPassword(DEMO_PASSWORD);
  await withTx(async (tx) => {
    // Shared deployments: set ADMIN_PASSWORD so the admin is not guessable from the README.
    const adminPw = process.env.ADMIN_PASSWORD ? await hashPassword(process.env.ADMIN_PASSWORD) : pw;
    await tx.query(`insert into users(role,email,password_hash,name,tag) values ('ADMIN','admin@demo.tomato.live',$1,'Ops Admin','demo')`, [adminPw]);
    for (const r of RESTAURANTS) {
      const u = (await tx.query(`insert into users(role,email,password_hash,name,tag) values ('RESTAURANT',$1,$2,$3,'demo') returning id`, [r.email, pw, r.name])).rows[0];
      await tx.query(
        `insert into restaurants(id,name,cuisine,address,prep_minutes,rating,location) values ($1,$2,$3,$4,$5,$6,ST_SetSRID(ST_MakePoint($7,$8),4326)::geography)`,
        [u.id, r.name, r.cuisine, r.address, r.prep, r.rating, r.lng, r.lat],
      );
      let i = 0;
      for (const [name, desc, cat, price, veg] of r.menu) {
        await tx.query(`insert into menu_items(restaurant_id,name,description,category,price,is_veg,sort_order) values ($1,$2,$3,$4,$5,$6,$7)`, [u.id, name, desc, cat, price, veg, i++]);
      }
    }
    for (const [email, name, lat, lng] of RIDERS) {
      const u = (await tx.query(`insert into users(role,email,password_hash,name,tag,phone) values ('RIDER',$1,$2,$3,'demo','+91 90000 0000') returning id`, [email, pw, name])).rows[0];
      await tx.query(`insert into riders(id, capacity, status) values ($1, 2, 'OFFLINE')`, [u.id]);
      await tx.query(`insert into rider_locations(rider_id, location, recorded_at, last_seen) values ($1, ST_SetSRID(ST_MakePoint($2,$3),4326)::geography, now() - interval '1 hour', now() - interval '1 hour')`, [u.id, lng, lat]);
    }
    for (const [email, name, address, lat, lng] of CUSTOMERS) {
      const u = (await tx.query(`insert into users(role,email,password_hash,name,tag) values ('CUSTOMER',$1,$2,$3,'demo') returning id`, [email, pw, name])).rows[0];
      await tx.query(`insert into customers(id,address,location) values ($1,$2,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography)`, [u.id, address, lng, lat]);
    }
  });
  log(`seed: demo accounts created (password ${DEMO_PASSWORD})`);
}

if (process.argv[1]?.endsWith('seed.ts') || process.argv[1]?.endsWith('seed.js')) {
  seed().then(() => pool.end()).catch((e) => { console.error(e); process.exit(1); });
}
