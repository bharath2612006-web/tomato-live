-- READY -> first offer latency for recent orders, split by whether the order found no
-- eligible rider before its first offer (i.e. it queued behind exhausted capacity).
-- Usage: psql "$DATABASE_URL" -v since="'15 minutes'" -f scripts/load-tests/ready-to-offer.sql
with o as (
  select o.id, o.ready_at,
         (select min(e.created_at) from dispatch_events e where e.order_id = o.id and e.type = 'offer_created') as first_offer
  from orders o
  where o.ready_at > now() - (:since)::interval
), s as (
  select o.*,
         exists (select 1 from dispatch_events e
                  where e.order_id = o.id and e.type = 'no_rider' and e.created_at <= o.first_offer) as waited
  from o where first_offer is not null
)
select case when waited then 'waited for capacity' else 'capacity available' end as segment,
       count(*) as orders,
       round(percentile_cont(0.50) within group (order by extract(epoch from first_offer - ready_at))::numeric, 2) as p50_s,
       round(percentile_cont(0.95) within group (order by extract(epoch from first_offer - ready_at))::numeric, 2) as p95_s,
       round(percentile_cont(0.99) within group (order by extract(epoch from first_offer - ready_at))::numeric, 2) as p99_s,
       round(max(extract(epoch from first_offer - ready_at))::numeric, 2) as max_s
from s
group by 1 order by 1;
