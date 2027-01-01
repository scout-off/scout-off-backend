#![no_std]

#[cfg(test)]
extern crate std;

pub mod access;
pub mod errors;
pub mod events;
pub mod storage;

#[cfg(test)]
mod access_tests;

pub use errors::Error;

/// Default platform fee in basis points (500 = 5 %).
pub const DEFAULT_PLATFORM_FEE_BPS: u32 = 500;

/// Maximum allowed platform fee in basis points (10_000 = 100 %).
pub const MAX_PLATFORM_FEE_BPS: u32 = 10_000;
