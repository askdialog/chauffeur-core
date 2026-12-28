fn main() -> anyhow::Result<()> {
    if let Some(defaults) = option_env!("CHAUFFEUR_DEFAULTS").filter(|s| !s.trim().is_empty()) {
        chauffeurd::settings::set_distribution_defaults(defaults)?;
    }
    chauffeurd::runtime::main(Vec::new())
}
