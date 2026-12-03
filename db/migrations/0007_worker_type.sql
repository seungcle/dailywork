-- 근무자 구분. laborer(작업자)는 정산 대상, staff(직원)는 출퇴근만 기록하고 정산에서 뺀다.
-- 기존 근무자는 모두 작업자로 둔다.
ALTER TABLE workers ADD COLUMN worker_type text NOT NULL DEFAULT 'laborer' CHECK (worker_type IN ('laborer', 'staff'));
