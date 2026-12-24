# What is running

This branch does not hold Cliniqo's code. It says which version of Cliniqo runs on the
[GitOps platform](https://github.com/Nameless770/GitOps), and how. CI commits every new version
here, Argo CD deploys it within a minute or two, and `git revert` undoes it.

`vercel.json` is here only to stop Vercel from trying to build this branch.
