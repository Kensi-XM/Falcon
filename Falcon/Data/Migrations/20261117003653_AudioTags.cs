using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Falcon.Data.Migrations
{
    /// <inheritdoc />
    public partial class AudioTags : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "MediaInfo",
                table: "Files",
                type: "TEXT",
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "MediaInfo",
                table: "Files");
        }
    }
}
