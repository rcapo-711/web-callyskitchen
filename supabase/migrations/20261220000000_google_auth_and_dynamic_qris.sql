-- ==============================================================================
-- CALLS KITCHEN - MIGRASI GOOGLE OAUTH & DUKUNGAN QRIS DINAMIS
-- Aman dijalankan berulang kali (non-destruktif / idempoten)
-- ==============================================================================

-- 1. Perbarui trigger handle_new_user agar mendukung metadata Google OAuth
--    (Google mengirim nama pada key 'name' atau 'full_name', dan tidak mengirim phone/address)
--    Tidak menimpa phone/address yang sudah tersimpan jika user sudah pernah ada.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    INSERT INTO public.profiles (id, full_name, phone, address, created_at, updated_at)
    VALUES (
        NEW.id,
        COALESCE(
            NULLIF(NEW.raw_user_meta_data->>'full_name', ''),
            NULLIF(NEW.raw_user_meta_data->>'name', ''),
            split_part(NEW.email, '@', 1)
        ),
        COALESCE(NEW.raw_user_meta_data->>'phone', ''),
        COALESCE(NEW.raw_user_meta_data->>'address', ''),
        NOW(),
        NOW()
    )
    ON CONFLICT (id) DO UPDATE
    SET full_name = COALESCE(NULLIF(public.profiles.full_name, ''), EXCLUDED.full_name),
        phone = COALESCE(NULLIF(public.profiles.phone, ''), EXCLUDED.phone),
        address = COALESCE(NULLIF(public.profiles.address, ''), EXCLUDED.address),
        updated_at = NOW();

    -- Tetap berikan role 'customer' secara default (role admin hanya lewat SQL Editor)
    INSERT INTO public.user_roles (user_id, role, created_at)
    VALUES (NEW.id, 'customer', NOW())
    ON CONFLICT (user_id, role) DO NOTHING;

    RETURN NEW;
END;
$$;

-- 2. Tambah index pada payments.gateway_reference untuk mempercepat pencarian webhook
CREATE INDEX IF NOT EXISTS idx_payments_gateway_ref ON public.payments(gateway_reference);

-- 3. Izinkan pengguna yang terautentikasi membuat catatan pembayaran awal untuk pesanannya sendiri
--    (diperlukan untuk mode COD / QRIS statis-ke-dinamis ketika Edge Function Midtrans belum aktif).
--    Pengguna TETAP tidak dapat mengubah status pembayaran menjadi 'paid' secara langsung!
DROP POLICY IF EXISTS "Users can insert initial pending payment for own orders" ON public.payments;
CREATE POLICY "Users can insert initial pending payment for own orders"
ON public.payments FOR INSERT
WITH CHECK (
    status IN ('unpaid', 'pending')
    AND EXISTS (
        SELECT 1 FROM public.orders
        WHERE orders.id = payments.order_id
        AND orders.user_id = auth.uid()
    )
);

-- 4. Izinkan pengguna memperbarui bukti transfer (payment_details) saat status masih 'pending'
--    (tetap dilarang mengubah kolom status menjadi 'paid' dari client — hanya admin/service_role!).
DROP POLICY IF EXISTS "Users can attach proof on own pending payment" ON public.payments;
CREATE POLICY "Users can attach proof on own pending payment"
ON public.payments FOR UPDATE
USING (
    status = 'pending'
    AND EXISTS (
        SELECT 1 FROM public.orders
        WHERE orders.id = payments.order_id
        AND orders.user_id = auth.uid()
    )
)
WITH CHECK (
    status = 'pending'
    AND EXISTS (
        SELECT 1 FROM public.orders
        WHERE orders.id = payments.order_id
        AND orders.user_id = auth.uid()
    )
);
