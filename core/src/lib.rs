//! Cœur de MDReader : tout ce qui décide et tout ce qui touche au disque, sans dépendre de la
//! fenêtre.
//!
//! Un document peut venir d'un inconnu. Deux principes :
//! - les règles ([`rules`]) jugent un chemin ou un lien **avant** le moindre accès au disque ;
//! - un seul module ([`disk`]) touche au disque, et les contrôles observent ce qu'il touche.

#![cfg(windows)]

pub mod disk;
pub mod document;
pub mod images;
pub mod rules;
pub mod session;

#[cfg(test)]
mod testing;
