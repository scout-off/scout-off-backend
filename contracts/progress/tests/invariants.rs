/// Property-based invariant tests for the `progress` contract.
///
/// Invariants verified:
///   P1. After any sequence of `approve_milestone` calls, a player's `progress_level`
///       never exceeds 3 and never decreases.
///   P2. Each milestone may be approved at most once — a second approval on the same
///       milestone_id must return an error.
///   P3. Approved milestone count per player never goes negative — the history list
///       can only grow, never shrink.
///   P4. Only registered (non-revoked) validators can submit or approve milestones.
///   P5. `"identity"` approval raises level to at least 1; `"performance"` to at least 2.
///   P6. Unknown milestone types are rejected at approval time.
///   P7. A milestone is never both approved and rejected.
///
/// Each proptest! block runs 10 000 cases (ProptestConfig::with_cases).
#[cfg(test)]
mod progress_invariants {
    use progress::{ProgressContract, ProgressContractClient};
    use proptest::prelude::*;
    use register::{RegisterContract, RegisterContractClient};
    use soroban_sdk::{testutils::Address as _, Address, Env, String};

    // ── helpers ──────────────────────────────────────────────────────────────

    /// Number of cases to run per proptest! block. Defaults to 10 000 (the
    /// project standard) but can be overridden via PROPTEST_CASES — e.g. CI
    /// uses a smaller value for fast PR feedback within its time budget,
    /// while nightly/local runs keep the full 10 000.
    fn proptest_cases() -> u32 {
        std::env::var("PROPTEST_CASES")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(10_000)
    }

    fn setup(
        env: &Env,
    ) -> (
        ProgressContractClient<'_>,
        RegisterContractClient<'_>,
        Address, // admin
        Address, // default registered validator
    ) {
        env.mock_all_auths();

        let admin = Address::generate(env);
        let token = Address::generate(env);

        let reg_id = env.register_contract(None, RegisterContract);
        let prog_id = env.register_contract(None, ProgressContract);

        let reg = RegisterContractClient::new(env, &reg_id);
        let prog = ProgressContractClient::new(env, &prog_id);

        reg.initialize(&admin, &token, &100u32);
        prog.initialize(&admin, &reg_id);
        reg.set_authorized_updater(&prog_id);

        let validator = Address::generate(env);
        prog.register_validator(&validator);

        (prog, reg, admin, validator)
    }

    fn new_player(env: &Env, reg: &RegisterContractClient<'_>) -> u64 {
        let w = Address::generate(env);
        reg.register_player(
            &w,
            &String::from_str(env, "ipfs://meta"),
            &String::from_str(env, "forward"),
            &String::from_str(env, "europe"),
        )
    }

    fn soroban_str(env: &Env, s: &str) -> String {
        String::from_str(env, s)
    }

    // ── P1: progress_level ∈ [0,3] and monotonically non-decreasing ──────────

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(proptest_cases()))]

        /// Arbitrary sequences of identity/performance approvals must keep the player's
        /// progress_level in [0, 3] and must never decrease it.
        #[test]
        fn prop_progress_level_in_bounds_and_monotonic(
            // true = identity (→1), false = performance (→2)
            types in proptest::collection::vec(any::<bool>(), 1..=30),
        ) {
            let env = Env::default();
            let (prog, reg, _, validator) = setup(&env);
            let player_id = new_player(&env, &reg);

            let mut min_expected: u32 = 0;

            for is_identity in types {
                let mtype = if is_identity { "identity" } else { "performance" };
                let mid = prog.submit_milestone(
                    &validator,
                    &player_id,
                    &soroban_str(&env, mtype),
                    &soroban_str(&env, "ipfs://ev"),
                );
                prog.approve_milestone(&validator, &mid);

                let level = reg.get_player(&player_id).progress_level;
                let type_floor = if is_identity { 1u32 } else { 2u32 };
                min_expected = min_expected.max(type_floor);

                prop_assert!(level <= 3, "progress_level {} > 3", level);
                prop_assert!(
                    level >= min_expected,
                    "progress_level {} < expected minimum {}",
                    level, min_expected
                );
            }
        }
    }

    // ── P2: each milestone approved at most once ──────────────────────────────

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(proptest_cases()))]

        /// A second call to approve_milestone with the same milestone_id must always
        /// return an error regardless of how many milestones exist.
        #[test]
        fn prop_double_approval_always_fails(
            n_before in 0usize..=5,
            n_after  in 0usize..=5,
        ) {
            let env = Env::default();
            let (prog, reg, _, validator) = setup(&env);
            let player_id = new_player(&env, &reg);

            // Submit and approve `n_before` extra milestones first.
            for _ in 0..n_before {
                let mid = prog.submit_milestone(
                    &validator, &player_id,
                    &soroban_str(&env, "identity"),
                    &soroban_str(&env, "ipfs://pre"),
                );
                prog.approve_milestone(&validator, &mid);
            }

            // The target milestone.
            let target_mid = prog.submit_milestone(
                &validator, &player_id,
                &soroban_str(&env, "performance"),
                &soroban_str(&env, "ipfs://target"),
            );
            prog.approve_milestone(&validator, &target_mid);

            // Approve `n_after` more milestones.
            for _ in 0..n_after {
                let mid = prog.submit_milestone(
                    &validator, &player_id,
                    &soroban_str(&env, "identity"),
                    &soroban_str(&env, "ipfs://post"),
                );
                prog.approve_milestone(&validator, &mid);
            }

            // Second approval of the target must fail.
            let result = prog.try_approve_milestone(&validator, &target_mid);
            prop_assert!(
                result.is_err(),
                "second approval of milestone {} must fail",
                target_mid
            );
        }
    }

    // ── P3: approved milestone count never decreases ─────────────────────────

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(proptest_cases()))]

        /// For any n submit+approve pairs, get_milestones must return a list whose
        /// length equals n (approved) plus any pending ones; it must never shrink.
        #[test]
        fn prop_milestone_count_monotonically_increases(
            ops in proptest::collection::vec(any::<bool>(), 1..=20),
        ) {
            let env = Env::default();
            let (prog, reg, _, validator) = setup(&env);
            let player_id = new_player(&env, &reg);

            let mut total_submitted: u32 = 0;

            for approve in ops {
                let mid = prog.submit_milestone(
                    &validator, &player_id,
                    &soroban_str(&env, "identity"),
                    &soroban_str(&env, "ipfs://ev"),
                );
                total_submitted += 1;

                if approve {
                    prog.approve_milestone(&validator, &mid);
                }

                let history_len = prog.get_milestones(&player_id).len();
                prop_assert_eq!(
                    history_len, total_submitted,
                    "milestone history length {} must equal total submitted {}",
                    history_len, total_submitted
                );
            }
        }
    }

    // ── P7: a milestone is never both approved and rejected ───────────────────

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(proptest_cases()))]

        /// For any sequence of approve/reject decisions on freshly submitted
        /// milestones, the first terminal decision wins: a milestone that was
        /// approved can never be rejected and vice versa.
        #[test]
        fn prop_milestone_never_both_approved_and_rejected(
            // true = approve, false = reject
            decisions in proptest::collection::vec(any::<bool>(), 1..=20),
        ) {
            let env = Env::default();
            let (prog, reg, _, validator) = setup(&env);
            let player_id = new_player(&env, &reg);

            for approve in decisions {
                let mid = prog.submit_milestone(
                    &validator, &player_id,
                    &soroban_str(&env, "identity"),
                    &soroban_str(&env, "ipfs://ev"),
                );

                if approve {
                    prog.approve_milestone(&validator, &mid);
                    // A rejected milestone cannot be approved, so rejecting an
                    // already-approved milestone must fail.
                    let reject_res = prog.try_reject_milestone(&validator, &mid, &1u32);
                    prop_assert!(
                        reject_res.is_err(),
                        "rejecting approved milestone {} must fail",
                        mid
                    );
                } else {
                    prog.reject_milestone(&validator, &mid, &1u32);
                    // An approved milestone cannot be rejected, so approving a
                    // rejected milestone must fail.
                    let approve_res = prog.try_approve_milestone(&validator, &mid);
                    prop_assert!(
                        approve_res.is_err(),
                        "approving rejected milestone {} must fail",
                        mid
                    );
                }
            }
        }
    }

    // ── P4: unregistered validators 
