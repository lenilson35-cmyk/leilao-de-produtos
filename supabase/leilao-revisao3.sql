-- ============================================================
-- Leilão de Produtos — revisão 3 (2027-01-01)
-- Rodar no SQL Editor do projeto Supabase `magazuli`, depois das
-- migrações anteriores do leilão. Idempotente, só objetos leilao_*
-- (e o bucket de fotos do próprio leilão).
-- Correções:
--  1. Chave Pix manual do dono não vai mais para usuário comum.
--  2. Estorno total de pacote/recarga desfaz créditos; Admin separa.
--  3. Admin: "a receber" é só comissão pendente (crédito não é dívida).
--  4. Anúncio valida categoria/cidade/tamanhos/incremento/foto no banco.
--  5. Cadastro completo exige nome e WhatsApp brasileiro válido.
--  6. Busca pública não interpreta %/_ como curinga.
--  7. Sessões vencidas do Admin são limpas; valor/anúncio fixo R$ 3,00.
-- ============================================================

update public.leilao_platform_settings
   set listing_fee_cents=300,
       responsible_name=case
         when lower(trim(coalesce(responsible_name,''))) in ('','lenilson aires da silva')
         then 'Lenilson Aires da Silva' else responsible_name end
 where id=1;

alter table public.leilao_notifications
  drop constraint if exists leilao_notifications_kind_check;
alter table public.leilao_notifications
  add constraint leilao_notifications_kind_check
  check(kind in('outbid','won','sold','approved','package','refund'));

alter table public.leilao_credit_purchases
  add column if not exists refunded_at timestamptz;
alter table public.leilao_credit_purchases
  drop constraint if exists leilao_credit_purchases_status_check;
alter table public.leilao_credit_purchases
  add constraint leilao_credit_purchases_status_check
  check(status in('pending','confirmed','refunded'));
do $$ begin
  if not exists(select 1 from pg_constraint
                where conname='leilao_credit_purchases_valor_creditos_ok') then
    alter table public.leilao_credit_purchases
      add constraint leilao_credit_purchases_valor_creditos_ok
      check(amount_cents between 1500 and 500000
            and credits=floor(amount_cents/300)::int);
  end if;
end $$;

-- Confirmação não recredita compra já estornada.
create or replace function public.leilao_credit_package(
  p_external_ref text,p_payment_id text,p_paid_cents bigint)
returns boolean
language plpgsql security definer set search_path=public as $$
declare cp public.leilao_credit_purchases%rowtype;
begin
  select * into cp from public.leilao_credit_purchases
   where external_ref=p_external_ref for update;
  if not found then return false; end if;
  if cp.status='confirmed' then return true; end if;
  if cp.status='refunded' then return false; end if;
  if coalesce(p_paid_cents,0) < cp.amount_cents then return false; end if;
  update public.leilao_credit_purchases
     set status='confirmed',payment_id=p_payment_id,confirmed_at=now()
   where id=cp.id;
  update public.leilao_profiles
     set listing_credits=listing_credits+cp.credits where id=cp.user_id;
  insert into public.leilao_notifications(user_id,kind,message)
  values(cp.user_id,'package','Pagamento confirmado: +'||cp.credits||
    ' créditos de anúncio na sua conta.');
  return true;
end $$;
revoke execute on function public.leilao_credit_package(text,text,bigint)
  from public, anon, authenticated;
grant execute on function public.leilao_credit_package(text,text,bigint)
  to service_role;

-- Estorno total confirmado no Asaas: tira os créditos ainda disponíveis,
-- sem deixar saldo negativo. Se parte já foi usada em anúncio, o Admin
-- mostra o estorno para o dono conferir; anúncio já no ar não é apagado.
create or replace function public.leilao_refund_credit_purchase(
  p_external_ref text,p_payment_id text,p_paid_cents bigint)
returns boolean
language plpgsql security definer set search_path=public as $$
declare cp public.leilao_credit_purchases%rowtype; v_remove int;
begin
  select * into cp from public.leilao_credit_purchases
   where external_ref=p_external_ref for update;
  if not found then return false; end if;
  if cp.status='refunded' then return true; end if;
  if coalesce(p_paid_cents,0) < cp.amount_cents then return false; end if;
  if cp.status='confirmed' then
    select least(listing_credits,cp.credits) into v_remove
      from public.leilao_profiles where id=cp.user_id for update;
    update public.leilao_profiles
       set listing_credits=listing_credits-coalesce(v_remove,0)
     where id=cp.user_id;
  end if;
  update public.leilao_credit_purchases
     set status='refunded',payment_id=coalesce(payment_id,p_payment_id),
         refunded_at=now()
   where id=cp.id;
  if cp.status='confirmed' then
    insert into public.leilao_notifications(user_id,kind,message)
    values(cp.user_id,'refund','O pagamento dos seus créditos foi estornado. Os créditos dessa compra foram retirados do saldo disponível.');
  end if;
  return true;
end $$;
revoke execute on function public.leilao_refund_credit_purchase(text,text,bigint)
  from public, anon, authenticated;
grant execute on function public.leilao_refund_credit_purchase(text,text,bigint)
  to service_role;

create or replace function public.leilao_profile_complete(p public.leilao_profiles)
returns boolean
language sql immutable as $$
  select coalesce(char_length(trim(p.name)),0)>=3
     and p.whatsapp ~ '^55[1-9][0-9]9?[0-9]{8}$'
     and p.terms_accepted_at is not null
     and public.leilao_valid_cpf(p.cpf)
     and coalesce(char_length(public.leilao_cpf_digits(p.cep)),0)=8
     and coalesce(trim(p.street),'')<>''
     and coalesce(trim(p.street_number),'')<>''
     and coalesce(trim(p.neighborhood),'')<>''
     and coalesce(trim(p.city),'')<>''
     and public.leilao_valid_uf(p.uf)
$$;

create or replace function public.leilao_create_listing(
  p_title text,p_description text,p_category text,p_condition text,p_city text,
  p_images text[],p_start_cents bigint,p_increment_cents bigint,p_duration_days int,
  p_video_path text default null)
returns table(item_id uuid,listing_fee_cents bigint,commission_bps int,
  item_status text,credits_left int,needs_package boolean)
language plpgsql security definer set search_path=public as $$
declare me public.leilao_profiles%rowtype; s public.leilao_platform_settings%rowtype;
  v_id uuid; v_live boolean;
begin
  me := public.leilao_require_profile();
  if length(trim(coalesce(p_title,'')))<3 or length(trim(coalesce(p_title,'')))>120 then raise exception 'TITULO_INVALIDO'; end if;
  if length(trim(coalesce(p_description,'')))<10 or length(trim(coalesce(p_description,'')))>3000 then raise exception 'DESCRICAO_INVALIDA'; end if;
  if coalesce(nullif(trim(p_category),''),'Outros') not in(
    'Eletrônicos','Celulares','TVs e áudio','Informática','Games','Eletrodomésticos',
    'Móveis','Veículos e peças','Ferramentas','Esporte e lazer','Moda','Colecionáveis','Outros')
    then raise exception 'CATEGORIA_INVALIDA'; end if;
  if length(trim(coalesce(p_city,'')))>100 then raise exception 'CIDADE_INVALIDA'; end if;
  if p_duration_days not in(1,3,5,7,10,15) then raise exception 'DURACAO_INVALIDA'; end if;
  if coalesce(p_start_cents,0)<100 then raise exception 'PRECO_INICIAL_MINIMO_R1'; end if;
  if p_start_cents>1000000000 then raise exception 'PRECO_INICIAL_ALTO_DEMAIS'; end if;
  if coalesce(p_increment_cents,0)<100 then raise exception 'INCREMENTO_MINIMO_R1'; end if;
  if p_increment_cents>1000000000 then raise exception 'INCREMENTO_ALTO_DEMAIS'; end if;
  if coalesce(array_length(p_images,1),0)>5 then raise exception 'MAXIMO_5_FOTOS'; end if;
  if exists(select 1 from unnest(coalesce(p_images,'{}')) as img
            where img not like me.id::text||'/%'
               or lower(img) !~ '\.(jpg|jpeg|png|webp)$') then raise exception 'FOTO_INVALIDA'; end if;
  if p_video_path is not null and (p_video_path not like me.id::text||'/%'
     or lower(p_video_path) !~ '\.(mp4|webm|mov)$') then raise exception 'VIDEO_INVALIDO'; end if;
  select * into me from public.leilao_profiles where id=me.id for update;
  select * into s from public.leilao_platform_settings where id=1;
  v_live := me.listing_credits>=1;
  if v_live then
    update public.leilao_profiles set listing_credits=listing_credits-1 where id=me.id;
  end if;
  insert into public.leilao_items(seller_id,title,description,category,condition,city,images,video_path,
    start_cents,increment_cents,duration_days,listing_fee_cents,commission_bps,current_cents,
    status,fee_status,fee_confirmed_at,approved_at,starts_at,ends_at)
  values(me.id,trim(p_title),trim(p_description),
    coalesce(nullif(trim(p_category),''),'Outros'),
    case when p_condition in('novo','usado','seminovo') then p_condition else 'usado' end,
    trim(coalesce(p_city,'')),coalesce(p_images,'{}'),p_video_path,
    p_start_cents,p_increment_cents,p_duration_days,
    300,s.commission_bps,p_start_cents,
    case when v_live then 'live' else 'pending' end,
    case when v_live then 'confirmed' else 'pending' end,
    case when v_live then now() end,
    case when v_live then now() end,
    case when v_live then now() end,
    case when v_live then now()+make_interval(days=>p_duration_days) end)
  returning id into v_id;
  return query select v_id,300::bigint,s.commission_bps,
    (case when v_live then 'live' else 'pending' end),
    (me.listing_credits - case when v_live then 1 else 0 end),
    (not v_live);
end $$;

create or replace function public.leilao_my_data() returns jsonb
language plpgsql security definer set search_path=public as $$
declare me public.leilao_profiles%rowtype;
begin
  if auth.uid() is null then raise exception 'NAO_LOGADO'; end if;
  perform public.leilao_finalize_expired();
  select * into me from public.leilao_profiles where id=auth.uid();
  if not found then
    return jsonb_build_object('profile',null,'my_items','[]'::jsonb,
      'my_bids','[]'::jsonb,'won_items','[]'::jsonb,'notifications','[]'::jsonb,
      'fee_payment',null,'listing_credits',0);
  end if;
  return jsonb_build_object(
    'profile', jsonb_build_object('id',me.id,'name',me.name,'email',me.email,
      'whatsapp',me.whatsapp,'terms_accepted_at',me.terms_accepted_at,
      'cpf',me.cpf,'cep',me.cep,'street',me.street,
      'street_number',me.street_number,'complement',me.complement,
      'neighborhood',me.neighborhood,'city',me.city,'uf',me.uf,
      'created_at',me.created_at,
      'profile_complete',public.leilao_profile_complete(me),'listing_credits',me.listing_credits),
    'my_items', coalesce((select jsonb_agg(jsonb_build_object(
        'id',i.id,'title',i.title,'images',to_jsonb(i.images),'video_path',i.video_path,'status',i.status,
        'fee_status',i.fee_status,'listing_fee_cents',i.listing_fee_cents,
        'commission_bps',i.commission_bps,'start_cents',i.start_cents,
        'current_cents',i.current_cents,'duration_days',i.duration_days,
        'starts_at',i.starts_at,'ends_at',i.ends_at,'winning_cents',i.winning_cents,
        'commission_cents',i.commission_cents,'seller_net_cents',i.seller_net_cents,
        'commission_status',i.commission_status,'created_at',i.created_at,
        'bids_count',(select count(*) from public.leilao_bids b where b.item_id=i.id),
        'winner_name',(select w.name from public.leilao_profiles w where w.id=i.winner_id),
        'winner_whatsapp',(select w.whatsapp from public.leilao_profiles w where w.id=i.winner_id))
        order by i.created_at desc)
      from public.leilao_items i where i.seller_id=me.id),'[]'::jsonb),
    'my_bids', coalesce((select jsonb_agg(x order by x->>'created_at' desc) from (
        select distinct on (b.item_id) jsonb_build_object(
          'item_id',i.id,'title',i.title,'images',to_jsonb(i.images),'status',i.status,
          'my_amount_cents',b.amount_cents,'current_cents',i.current_cents,
          'ends_at',i.ends_at,'created_at',b.created_at,
          'winning', i.status='live' and b.amount_cents=i.current_cents,
          'won', i.status='ended' and i.winner_id=me.id) as x
        from public.leilao_bids b join public.leilao_items i on i.id=b.item_id
        where b.bidder_id=me.id
        order by b.item_id,b.amount_cents desc,b.created_at desc) t),'[]'::jsonb),
    'won_items', coalesce((select jsonb_agg(jsonb_build_object(
        'id',i.id,'title',i.title,'images',to_jsonb(i.images),
        'winning_cents',i.winning_cents,'ended_at',i.ended_at,
        'seller_name',(select s.name from public.leilao_profiles s where s.id=i.seller_id),
        'seller_whatsapp',(select s.whatsapp from public.leilao_profiles s where s.id=i.seller_id))
        order by i.ended_at desc)
      from public.leilao_items i where i.winner_id=me.id and i.status='ended'),'[]'::jsonb),
    'notifications', coalesce((select jsonb_agg(to_jsonb(n) order by n.created_at desc)
      from (select * from public.leilao_notifications where user_id=me.id
            order by created_at desc limit 50) n),'[]'::jsonb),
    'listing_credits', me.listing_credits,
    -- Pagamento é automático pelo Asaas. A chave Pix manual antiga do dono
    -- nunca é entregue a usuário comum.
    'fee_payment', null);
end $$;

create or replace function public.leilao_admin_data(p_token text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare d jsonb; t jsonb;
begin
  d := public.leilao_admin_data_base(p_token);
  t := coalesce(d->'totals','{}'::jsonb) || jsonb_build_object(
    'packages_sold',(select count(*) from public.leilao_credit_purchases
      where status='confirmed' and purchase_type='pacote'),
    'package_revenue_cents',(select coalesce(sum(amount_cents),0)
      from public.leilao_credit_purchases
      where status='confirmed' and purchase_type='pacote'),
    'recharges_sold',(select count(*) from public.leilao_credit_purchases
      where status='confirmed' and purchase_type='recarga'),
    'recharge_revenue_cents',(select coalesce(sum(amount_cents),0)
      from public.leilao_credit_purchases
      where status='confirmed' and purchase_type='recarga'),
    'credits_outstanding',(select coalesce(sum(listing_credits),0) from public.leilao_profiles),
    'credits_granted',(select coalesce(sum(credits),0) from public.leilao_credit_purchases where status='confirmed'),
    'credits_used',greatest(0,(select coalesce(sum(credits),0) from public.leilao_credit_purchases where status='confirmed')
      - (select coalesce(sum(listing_credits),0) from public.leilao_profiles)),
    'refunds_count',(select count(*) from public.leilao_credit_purchases where status='refunded'),
    'refund_revenue_cents',(select coalesce(sum(amount_cents),0)
      from public.leilao_credit_purchases where status='refunded'),
    'revenue_receivable_cents',
      (select coalesce(sum(commission_cents),0) from public.leilao_items
        where commission_status='pending'),
    'revenue_received_cents',
      (select coalesce(sum(amount_cents),0) from public.leilao_credit_purchases where status='confirmed')
      + (select coalesce(sum(commission_cents),0) from public.leilao_items where commission_status='received'));
  return jsonb_set(d,'{totals}',t);
end $$;

revoke execute on function
  public.leilao_create_listing(text,text,text,text,text,text[],bigint,bigint,int,text)
  from public, anon, authenticated;
grant execute on function
  public.leilao_create_listing(text,text,text,text,text,text[],bigint,bigint,int,text)
  to authenticated;
revoke execute on function public.leilao_my_data()
  from public, anon, authenticated;
grant execute on function public.leilao_my_data() to authenticated;
revoke execute on function public.leilao_admin_data(text)
  from public, anon, authenticated;
grant execute on function public.leilao_admin_data(text) to authenticated;

-- Busca literal: % e _ digitados pela pessoa não viram curinga.
drop function if exists public.leilao_list_items(text,text,text);
create function public.leilao_list_items(
  p_search text default '',p_category text default '',p_status text default 'live')
returns table(id uuid,title text,category text,condition text,city text,images text[],
  start_cents bigint,current_cents bigint,increment_cents bigint,bids_count bigint,
  duration_days int,starts_at timestamptz,ends_at timestamptz,status text,
  winning_cents bigint,seller_name text,created_at timestamptz,has_video boolean)
language plpgsql security definer set search_path=public as $$
declare v_search text := replace(replace(replace(
  coalesce(p_search,''),'\','\\'),'%','\%'),'_','\_');
begin
  perform public.leilao_finalize_expired();
  return query
  select i.id,i.title,i.category,i.condition,i.city,i.images,i.start_cents,
    i.current_cents,i.increment_cents,
    (select count(*) from public.leilao_bids b where b.item_id=i.id),
    i.duration_days,i.starts_at,i.ends_at,i.status,i.winning_cents,
    coalesce(nullif(split_part(p.name,' ',1),''),'Vendedor'),i.created_at,
    i.video_path is not null
  from public.leilao_items i join public.leilao_profiles p on p.id=i.seller_id
  where i.status = case when coalesce(p_status,'live')='ended' then 'ended' else 'live' end
    and (coalesce(p_category,'')='' or i.category=p_category)
    and (v_search='' or i.title ilike '%'||v_search||'%' escape '\'
         or i.description ilike '%'||v_search||'%' escape '\')
  order by case when i.status='live' then i.ends_at end asc nulls last,
           i.created_at desc
  limit 200;
end $$;
revoke execute on function public.leilao_list_items(text,text,text)
  from public, anon, authenticated;
grant execute on function public.leilao_list_items(text,text,text)
  to anon, authenticated;

-- Valor por anúncio é fixo no pacote/recarga; comissão continua editável.
create or replace function public.leilao_admin_save_settings(
  p_token text,p_listing_fee_cents bigint,p_commission_bps int,
  p_owner_whatsapp text,p_owner_pix_key text,p_owner_pix_name text,
  p_responsible_name text default '') returns void
language plpgsql security definer set search_path=public as $$
begin
  if not public.leilao_admin_ok(p_token) then raise exception 'ACESSO_NAO_AUTORIZADO'; end if;
  if coalesce(p_listing_fee_cents,-1)<>300 then raise exception 'VALOR_ANUNCIO_FIXO_R3'; end if;
  if coalesce(p_commission_bps,-1) not between 0 and 5000 then raise exception 'COMISSAO_INVALIDA'; end if;
  update public.leilao_platform_settings set
    listing_fee_cents=300, commission_bps=p_commission_bps,
    owner_whatsapp=coalesce(public.leilao_normalize_whatsapp(p_owner_whatsapp),''),
    owner_pix_key=trim(coalesce(p_owner_pix_key,'')),
    owner_pix_name=trim(coalesce(p_owner_pix_name,'')),
    responsible_name=trim(coalesce(p_responsible_name,'')), updated_at=now()
  where id=1;
end $$;
revoke execute on function
  public.leilao_admin_save_settings(text,bigint,int,text,text,text,text)
  from public, anon, authenticated;
grant execute on function
  public.leilao_admin_save_settings(text,bigint,int,text,text,text,text)
  to authenticated;

-- Limpa sessões vencidas ao conferir o Admin (não acumula para sempre).
create index if not exists leilao_admin_sessions_expires_idx
  on public.leilao_admin_sessions(expires_at);
create or replace function public.leilao_admin_ok(p_token text) returns boolean
language plpgsql security definer set search_path=public,extensions as $$
begin
  delete from public.leilao_admin_sessions where expires_at<=now();
  return public.leilao_is_owner() and exists(
    select 1 from public.leilao_admin_sessions
     where token_hash=encode(extensions.digest(coalesce(p_token,''),'sha256'),'hex')
       and expires_at>now());
end $$;
revoke execute on function public.leilao_admin_ok(text)
  from public, anon, authenticated;
grant execute on function public.leilao_admin_ok(text) to authenticated;

-- Fotos aceitas na tela e no servidor são as mesmas: JPG, PNG ou WebP.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('leilao-item-photos','leilao-item-photos',true,10485760,
       array['image/jpeg','image/png','image/webp'])
on conflict(id) do update set public=true,file_size_limit=10485760,
  allowed_mime_types=array['image/jpeg','image/png','image/webp'];
