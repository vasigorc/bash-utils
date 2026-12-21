# this is a partial ~/.zshrc file
# don't rely on it entirely
# this file assumes presence of zsh, oh-my-zsh, and sdkman
# for zsh it assumes also that you've installed the following plugins: zsh-autosuggestions zsh-syntax-highlighting, zsh-nix-shell

# User binaries: the herdr installer and agents/install.sh put files here.
export PATH="$HOME/.local/bin:$PATH"

# Path to your oh-my-zsh installation.
export ZSH="$HOME/.oh-my-zsh"

# Set name of the theme to load --- if set to "random", it will
# load a random theme each time oh-my-zsh is loaded, in which case,
# to know which specific one was loaded, run: echo $RANDOM_THEME
# See https://github.com/ohmyzsh/ohmyzsh/wiki/Themes
ZSH_THEME="agnoster"

# checkout remote git branches interactively
alias fgcor='gco --track $(gbr | fzf | sed "s|origin/||")'
# fuzzy checkout branch
alias fgco='gco $(gbr | fzf | sed "s|origin/||")'
# Vim finder
alias vf='fd --type f --hidden --exclude .git | fzf-tmux -p | xargs nvim'
# Set list of themes to pick from when loading at random
# Setting this variable when ZSH_THEME=random will cause zsh to load
# a theme from this variable instead of looking in $ZSH/themes/
# If set to an empty array, this variable will have no effect.
# ZSH_THEME_RANDOM_CANDIDATES=( "robbyrussell" "agnoster" )

# Which plugins would you like to load?
# Standard plugins can be found in $ZSH/plugins/
# Custom plugins may be added to $ZSH_CUSTOM/plugins/
# Example format: plugins=(rails git textmate ruby lighthouse)
# Add wisely, as too many plugins slow down shell startup.
plugins=(git docker docker-compose gcloud kubectl kubectx mvn npm node rust sbt scala sdk terraform aws nix-shell zsh-autosuggestions zsh-syntax-highlighting)

# oh-my-zsh also loads $ZSH_CUSTOM/*.zsh. agents/install.sh links herdr.zsh
# (the hw and ht functions) there, so it needs no line in this file.
source $ZSH/oh-my-zsh.sh

# Make SDK available in the current shell
source "$HOME/.sdkman/bin/sdkman-init.sh"

export PAGER=""

export JAVA_HOME=/Users/vasilegorcinschi/.sdkman/candidates/java/current
alias vim="nvim"
export EDITOR='nvim'

export VIMCONFIG=~/.config/nvim
export VIMDATA=~/.local/share/nvim

# Setup fzf key bindings and fuzzy completion
eval "$(fzf --zsh)"

# Install fzf-git.sh before uncommenting: https://github.com/junegunn/fzf-git.sh
source ~/fzf-git.sh/fzf-git.sh

# Install eza before uncommenting: brew install eza
alias ls='eza -l --git --icons --group-directories-first'

# Detect OS and set clipboard command
if [[ "$OSTYPE" == "darwin"* ]]; then
    CLIPBOARD_CMD="pbcopy"
else
    CLIPBOARD_CMD="xclip -selection clipboard"
fi

# search through aliases and copy the alias to the clipboard
alias af='alias | fzf | cut -d= -f1 | $CLIPBOARD_CMD'
# search through history and copy the entry to the clipboard
alias hf='history | fzf | sed "s/^[ ]*[0-9]*[ ]*//" | $CLIPBOARD_CMD'

# Raise Pi max-token-compaction ceiling (default 140k) for 1M-context models.
export PI_MAX_COMPACTION_TOKENS=250000
